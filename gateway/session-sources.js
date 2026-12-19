import { digest } from "./channels.js";
import { frameInbound } from "./prompts.js";

// Use Pi's active projection. A source receipt alone cannot establish that a
// message still contributes to the model context after a branch or compaction.
function projection(SessionManager, file) {
  const session = SessionManager.open(file);
  const active = new Map();
  for (const { sourceEntry, messages } of session.buildSessionProjection().entries) {
    if (sourceEntry.type !== "message" || messages.length !== 1) continue;
    const { role, content } = messages[0];
    if (role !== "user" && role !== "assistant") continue;
    const text = typeof content === "string" ? content : content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    active.set(sourceEntry.id, { role, text, fingerprint: digest(session.getSessionId(), role, text) });
  }
  return active;
}

export async function sessionSources(db, job, previous) {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const before = previous ? projection(SessionManager, previous) : new Map();
  const revisions = new Map();
  const find = db.prepare(
    "SELECT * FROM conversation_sources WHERE thread=? AND source=? AND direction=?",
  );
  return {
    knownIds(history) {
      const known = [];
      for (const { id, revision, direction, speaker, text } of history) {
        const row = find.get(job.thread, digest(id), direction);
        if (!row || before.get(row.entry)?.fingerprint !== row.fingerprint) continue;
        if (row.content !== (direction === "inbound" ? digest(speaker, text) : digest(text))) continue;
        const version = digest(revision);
        const key = digest(row.job, direction);
        const bound = row.revision ?? revisions.get(key)?.version;
        if (bound && bound !== version) continue;
        // Live messages need not include a revision. Bind the first verified echo.
        if (!row.revision) revisions.set(key, { version, jobId: row.job, direction });
        known.push([id, revision]);
      }
      return known;
    },
    // Called inside the transaction committing this revision. Link the native
    // answer to its delivery ID only after the send has actually succeeded.
    commit(file, route, answer) {
      const bind = db.prepare("UPDATE conversation_sources SET revision=? WHERE job=? AND direction=?");
      for (const { version, jobId, direction } of revisions.values()) bind.run(version, jobId, direction);
      const entries = [...projection(SessionManager, file)].filter(([id]) => !before.has(id));
      const record = db.prepare(`INSERT INTO conversation_sources
        (thread,job,direction,source,content,entry,fingerprint) VALUES(?,?,?,?,?,?,?)`);
      const input = entries.findLast(([, message]) => message.role === "user");
      const output = entries.findLast(([, message]) => message.role === "assistant");
      if (input && input[1].text === frameInbound(route)) {
        // The archive uses stored UUIDs and canonical speaker labels. Keep
        // protocol IDs for routing and the original frame for native proof.
        const speaker = route.channel === "slack" ? route.actor
          : route.channel === "a2a" ? "Caller" : route.sender;
        record.run(job.thread, job.id, "inbound", digest(route.historySource ?? route.message),
          digest(speaker, route.caption || route.text), input[0], input[1].fingerprint);
      }
      if (output && output[1].text.trim() === answer)
        record.run(job.thread, job.id, "outbound", null, digest(answer), output[0], output[1].fingerprint);
    },
  };
}
