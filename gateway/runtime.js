import { answersCurrentMessage, answersEmail, matchesEmailBody } from "../extension/email-receipt.js";
import { sessionSources } from "./session-sources.js";
import { persistentConversation } from "./conversation.js";
import { identityStatus } from "./identity-status.js";
import { journalDirectory } from "./journal.js";
import {
  createPermissions,
  DEFAULT_PERMISSION_TIMEOUT_S,
  withoutMention,
} from "./permissions.js";
import { createContactResolver, describeSender } from "./contacts.js";
import { stripMarkdown } from "./prompts.js";
import { DatabaseSync } from "node:sqlite";
import {
  existsSync,
  mkdirSync,
  chmodSync,
  copyFileSync,
  readdirSync,
  rmSync,
  openSync,
  closeSync,
  fsyncSync,
} from "node:fs";
import { join } from "node:path";
import {
  digest,
  parseRoute,
  beforeTurn,
  recipientsAllowed,
  sendReply,
} from "./channels.js";
import { mentionsAgent } from "./companion.js";
import { parseA2AOutcome } from "../extension/a2a-outcome.js";
import { externalRoute, reportExternalFailure } from "./external.js";
import {
  completionSource,
  transcriptSource,
  waitsForTranscript,
} from "./media.js";
import { boundedReply } from "./reply-limits.js";
import { failureCategory, modelFailureCode } from "./diagnostics.js";
import { problem } from "../cli/errors.js";
import { describeDelivery, openDeliveryJournal } from "./delivery-journal.js";
import { deliveryNotification } from "./delivery.js";
import { runPiTurn } from "./pi.js";

const MAX_WAITING = 256;
// One sender's backlog must not use up the queue everyone shares.
const MAX_WAITING_PER_SENDER = 64;
const CONCURRENCY = 4;
const RETRIES = [1_000, 10_000, 60_000, 300_000];
const COMMANDS = new Set(["/clear", "/new", "/status", "/stop", "/cancel"]);
const PENDING = "('queued','reply','sending','running','report')";
const commandText = (route) =>
  (route.control ?? route.text).trim().toLowerCase();
// A known person is the same actor on every channel they write from. The
// report of a call belongs to the person who asked for the call.
const actorOf = (route) => route.person ?? (route.requester ?? route).sender;
// An approval question belongs to the conversation it was asked in. A first
// text to someone has no conversation yet, so that question is kept per number.
const peerKey = (route) => "peer:" + route.channel + ":" + route.sender;
const lineThread = (route) =>
  digest(route.channel, undefined, route.conversation, null);
const askedIn = (route) =>
  route.followUp
    ? route.conversation
      ? lineThread(route)
      : peerKey(route)
    : (route.conversationThread ?? route.thread);
const FAILED_TASK = JSON.stringify({
  intent: "fail",
  text: "Pi could not complete this task.",
});
// Slack reads these characters as links and mentions; show them as typed.
const literalSlack = (text) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function flush(path) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Receives authenticated event envelopes. No network listener or tunnel is started.
 * The caller owns the supplied identity and client, both for the same account.
 */
export function createGatewayRuntime(
  config,
  { client, identity, turn = runPiTurn, reply = sendReply, logger = console },
  { paused = false, slackConnected } = {},
) {
  if (!identity?.id || !config.home)
    throw problem("Gateway identity and state directory required.");
  const turnConfig = {
    ...config,
    identityId: identity.id,
    identity: identity.agentHandle || config.identity,
    ...identityStatus(identity, config.slackEnabled, slackConnected),
  };
  const dir = journalDirectory(config, identity);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const owner = new DatabaseSync(join(dir, "owner.sqlite"));
  try {
    owner.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    owner.close();
    throw problem(
      "Another gateway owns this identity's state. Stop it before starting another.",
    );
  }
  let db, delivery;
  try {
    db = new DatabaseSync(join(dir, "inbox.sqlite"));
    chmodSync(join(dir, "inbox.sqlite"), 0o600);
    db.exec(`PRAGMA busy_timeout=3000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT UNIQUE NOT NULL, thread TEXT NOT NULL, payload TEXT, answer TEXT, actor TEXT NOT NULL,
        sequence INTEGER, command TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS receipts(event TEXT PRIMARY KEY, job TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS media_wait(job TEXT PRIMARY KEY, source TEXT NOT NULL, deadline INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS waiting_source ON media_wait(source);
      CREATE TRIGGER IF NOT EXISTS media_finished AFTER UPDATE OF state ON jobs WHEN NEW.state != 'queued'
        BEGIN DELETE FROM media_wait WHERE job=NEW.id; END;
      CREATE TABLE IF NOT EXISTS diagnostics(job TEXT PRIMARY KEY, attempt INTEGER NOT NULL, category TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbound(channel TEXT, message TEXT, job TEXT NOT NULL, PRIMARY KEY(channel,message));
      CREATE TABLE IF NOT EXISTS notices(channel TEXT, message TEXT, state TEXT NOT NULL, received INTEGER NOT NULL, PRIMARY KEY(channel,message));
      DELETE FROM notices WHERE received < unixepoch() - 2592000;
      CREATE INDEX IF NOT EXISTS runnable ON jobs(state, due);
      CREATE INDEX IF NOT EXISTS job_thread ON jobs(thread, state);
      CREATE TABLE IF NOT EXISTS slack_engagement(thread TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS slack_session_generations(thread TEXT PRIMARY KEY, generation INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (
        thread TEXT PRIMARY KEY, revision TEXT NOT NULL, actor TEXT, sequence INTEGER
      );
      CREATE TABLE IF NOT EXISTS conversation_sources (
        thread TEXT NOT NULL, job TEXT NOT NULL, direction TEXT NOT NULL, source TEXT,
        content TEXT NOT NULL, entry TEXT NOT NULL, fingerprint TEXT NOT NULL, revision TEXT,
        PRIMARY KEY(job,direction)
      );
      CREATE INDEX IF NOT EXISTS conversation_source ON conversation_sources(thread,source,direction);
      CREATE TABLE IF NOT EXISTS placed_calls(call TEXT PRIMARY KEY, thread TEXT NOT NULL, payload TEXT NOT NULL, placed INTEGER NOT NULL);
      DELETE FROM placed_calls WHERE placed < unixepoch() - 604800;
      CREATE TABLE IF NOT EXISTS dispatches(event TEXT PRIMARY KEY, job TEXT, quarantined INTEGER NOT NULL DEFAULT 0, received INTEGER NOT NULL)`);
    db.exec("BEGIN IMMEDIATE");
    // A turn the last process left running is never run again. An agent that
    // sent a task, or an external source, is told so; other turns are left
    // for the operator.
    for (const row of db
      .prepare(
        "SELECT id,payload FROM jobs WHERE state='running' AND payload IS NOT NULL",
      )
      .all()) {
      const channel = JSON.parse(row.payload).channel;
      if (channel === "a2a")
        db.prepare(
          "UPDATE jobs SET state='reply', answer=?, attempts=0, due=0 WHERE id=?",
        ).run(FAILED_TASK, row.id);
      else if (channel === "external")
        db.prepare(
          "UPDATE jobs SET state='report', attempts=0, due=0 WHERE id=?",
        ).run(row.id);
    }
    db.exec(
      "UPDATE jobs SET state='uncertain' WHERE state IN ('sending','running')",
    );
    delivery = openDeliveryJournal(db);
    db.exec("COMMIT");
    // Transcripts of turns that never finished are not part of any session.
    const kept = new Set(
      db
        .prepare("SELECT revision FROM sessions")
        .all()
        .map((row) => digest(row.revision) + ".jsonl"),
    );
    for (const name of readdirSync(dir))
      if (/^[0-9a-f]{64}\.jsonl$/.test(name) && !kept.has(name))
        rmSync(join(dir, name), { force: true });
  } catch (error) {
    db?.close();
    owner.close();
    throw error;
  }

  const active = new Map();
  const permissions = createPermissions();
  const resolveContact = createContactResolver(client);
  const done = Promise.withResolvers();
  done.promise.catch(() => {});
  let timer,
    closed = false,
    closeTask;
  const pathFor = (id) => join(dir, digest(id) + ".jsonl");
  const getSession = db.prepare("SELECT * FROM sessions WHERE thread=?");
  const mark = db.prepare(
    "UPDATE jobs SET state=?, payload=NULL, answer=NULL WHERE id=?",
  );
  const stateOf = db.prepare("SELECT state FROM jobs WHERE id=?");
  const saveAnswer = db.prepare(
    "UPDATE jobs SET state='reply', answer=?, payload=?, attempts=0, due=0 WHERE id=?",
  );

  let inTransaction = false;
  // An enclosing transaction is joined, so a hosted dispatch link commits with the job it admits.
  function transaction(write) {
    if (inTransaction) return write();
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    try {
      write();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      inTransaction = false;
    }
  }

  function acceptVerified(event) {
    return admit(event).result;
  }

  // The job is the work this event's outcome follows; none when it needs no turn.
  function admit(event, conversation) {
    if (event.hosted_delivery && "conversation" in event.hosted_delivery && !conversation)
      throw new Error("Hosted conversation requires verified dispatch.");
    if (closed) throw new Error("Gateway closed.");
    if (typeof event?.id !== "string" || !event.id || event.id.length > 256)
      throw new Error("Missing event identifier.");
    const receipt = db
      .prepare("SELECT job FROM receipts WHERE event=?")
      .get(event.id);
    if (receipt) return { result: "duplicate", job: receipt.job };
    if (delivery.isEarly(event.id)) return { result: "duplicate" };
    if (event.event_type === "message.transcription_finished") {
      const source = completionSource(event);
      if (!source) return { result: "ignored" };
      const updated = db
        .prepare(
          "UPDATE jobs SET due=0 WHERE state='queued' AND id IN (SELECT job FROM media_wait WHERE source=?)",
        )
        .run(source);
      if (updated.changes) schedule();
      return { result: updated.changes ? "accepted" : "ignored" };
    }
    const notice = deliveryNotification(event, identity);
    if (notice) {
      // A delivery callback can precede the send response. Retain its status, not its body.
      transaction(() => {
        db.prepare(
          `INSERT INTO notices(channel,message,state,received) VALUES(?,?,?,unixepoch())
          ON CONFLICT(channel,message) DO UPDATE SET state=CASE WHEN excluded.state='failed' THEN 'failed' ELSE notices.state END, received=excluded.received`,
        ).run(notice.channel, notice.message, notice.state);
        const sent = db
          .prepare("SELECT job FROM outbound WHERE channel=? AND message=?")
          .get(notice.channel, notice.message);
        if (sent) {
          const status = db
            .prepare("SELECT state FROM notices WHERE channel=? AND message=?")
            .get(notice.channel, notice.message).state;
          mark.run(status, sent.job);
          db.prepare("INSERT INTO receipts(event,job) VALUES(?,?)").run(
            event.id,
            sent.job,
          );
        } else {
          delivery.defer(event.id, notice.channel, notice.message);
        }
      });
      return { result: "accepted" };
    }
    const route =
      event.event_type === "inbound.received"
        ? externalRoute(event, config.allowedSenders)
        : parseRoute(event, identity, config.allowedSenders, config);
    if (!route) return { result: "ignored" };
    if (conversation) {
      route.memories = [];
      route.requiresBackground = true;
      route.backgroundRef = conversation.reference;
    }
    // The report of a call this agent placed belongs to whoever asked for it.
    if (route.channel === "call" && route.callOutbound) {
      const placed = db
        .prepare("SELECT thread,payload FROM placed_calls WHERE call=?")
        .get(route.conversation);
      if (placed) {
        route.requester = JSON.parse(placed.payload);
        route.person = route.requester.person ?? null;
        route.thread = placed.thread;
      }
    }
    if (conversation) {
      // Never use an address-book match to cross a hosted conversation boundary.
      route.thread = digest("conversation", conversation.session_key, route.conversationThread);
    }
    // Distinct subscriptions can deliver a single source message under different event IDs.
    let id = digest(
      identity.id,
      route.channel,
      route.source ?? route.thread,
      route.message,
    );
    // Older journals used each top-level phone message's own ID as a subthread.
    // Preserve the original receipt if that source is replayed after upgrading.
    if (
      !route.subthread &&
      !route.companion &&
      ["imessage", "whatsapp"].includes(route.channel)
    ) {
      const legacyThread = digest(
        route.channel,
        route.connection,
        route.conversation,
        route.message,
      );
      const legacy = digest(
        identity.id,
        route.channel,
        legacyThread,
        route.message,
      );
      if (stateOf.get(legacy)) id = legacy;
    }
    if (stateOf.get(id)) {
      db.prepare("INSERT INTO receipts(event,job) VALUES(?,?)").run(
        event.id,
        id,
      );
      return { result: "duplicate", job: id };
    }
    if (
      route.status === "existing-thread" &&
      // A Slack thread can span several authorized Pi sessions. Plain
      // sessions from earlier versions are keyed by the transport thread.
      !getSession.get(route.conversationThread) &&
      !getSession.get(route.thread) &&
      !db.prepare("SELECT 1 FROM slack_engagement WHERE thread=?").get(route.conversationThread) &&
      !db.prepare(`SELECT 1 FROM jobs WHERE state IN ${PENDING} AND
          (thread=? OR json_extract(payload,'$.conversationThread')=?)`)
        .get(route.thread, route.conversationThread)
    )
      return { result: "ignored" };
    // While an approval question is open, the asker's next message answers
    // it. A question about a finished call is asked on that person's line.
    const said = route.control ?? route.text;
    const offer = (key) =>
      permissions.answer(
        key,
        route.sender,
        withoutMention(said, identity.agentHandle),
        // Only a text can reach this point unaddressed in a mention-only group.
        {
          mentioned:
            route.channel !== "sms" ||
            mentionsAgent(said, identity.agentHandle),
        },
      );
    if (
      !["a2a", "external", "call", "computer"].includes(route.channel) &&
      (offer(askedIn(route)) ??
        (route.channel === "sms" && !route.group
          ? offer(peerKey(route))
          : null)) === "answered"
    ) {
      transaction(() => {
        db.prepare(
          "INSERT INTO jobs(id,thread,actor,command,state) VALUES(?,?,?,'/permission','done')",
        ).run(id, route.thread, actorOf(route));
        db.prepare("INSERT INTO receipts(event,job) VALUES(?,?)").run(
          event.id,
          id,
        );
      });
      return { result: "accepted", job: id };
    }
    const text = commandText(route);
    const command = COMMANDS.has(text) ? text : null;
    if (
      command &&
      (route.noControls ||
        route.channel === "a2a" ||
        route.sponsored ||
        route.companion)
    )
      return { result: "ignored" };
    if (
      db.prepare(`SELECT count(*) n FROM jobs WHERE state IN ${PENDING}`).get()
        .n >=
      MAX_WAITING + (command ? 8 : 0)
    ) {
      throw new Error("Gateway queue is full.");
    }
    if (
      !command &&
      db
        .prepare(
          `SELECT count(*) n FROM jobs WHERE actor=? AND state IN ${PENDING}`,
        )
        .get(actorOf(route)).n >= MAX_WAITING_PER_SENDER
    )
      throw new Error("Gateway queue is full for this sender.");
    transaction(() => {
      if (route.requester)
        db.prepare("DELETE FROM placed_calls WHERE call=?").run(
          route.conversation,
        );
      db.prepare(
        "INSERT INTO jobs(id,thread,actor,sequence,command,payload,state) VALUES(?,?,?,?,?,?,?)",
      ).run(
        id,
        route.thread,
        actorOf(route),
        route.sequence ?? null,
        command,
        JSON.stringify(route),
        route.reportError ? "report" : "queued",
      );
      if (waitsForTranscript(route)) {
        const source = transcriptSource(route);
        if (source)
          db.prepare(
            "INSERT INTO media_wait(job,source,deadline) VALUES(?,?,?)",
          ).run(id, source, Date.now() + 60_000);
      }
      db.prepare("INSERT INTO receipts(event,job) VALUES(?,?)").run(
        event.id,
        id,
      );
    });
    schedule();
    return { result: "accepted", job: id };
  }

  const PENDING_STATES = ["queued", "running", "reply", "sending", "report"];

  // A hosted delivery's outcome, in the vocabulary of the delivery owner.
  function outcome(eventId) {
    const row = db
      .prepare(
        `SELECT d.job, d.quarantined, j.state, x.category FROM dispatches d
        LEFT JOIN jobs j ON j.id=d.job LEFT JOIN diagnostics x ON x.job=d.job WHERE d.event=?`,
      )
      .get(eventId);
    if (!row) return "absent";
    if (row.quarantined) return "failed";
    if (!row.job) return "completed";
    if (PENDING_STATES.includes(row.state)) return "pending";
    if (["done", "ignored", "canceled"].includes(row.state)) return "completed";
    if (row.state === "failed") {
      const code = row.category?.startsWith("conversation-")
        ? "native_dispatch_failed"
        : modelFailureCode(row.category);
      return code ? { state: "failed", code } : "failed";
    }
    return "uncertain";
  }

  async function dispatchConversation(event) {
    if (!config.localDelivery) throw new Error("Expected a hosted delivery.");
    event = structuredClone(event);
    const conversation = await persistentConversation(event, identity.id, config.contactMemories);
    return dispatch(event, conversation);
  }

  function dispatch(event, conversation) {
    const known = outcome(event.id);
    if (known !== "absent") return known;
    db.prepare(
      `DELETE FROM dispatches WHERE received < unixepoch() - 1209600 AND (quarantined=1 OR job IS NULL
      OR job IN (SELECT id FROM jobs WHERE state IN ('done','ignored','canceled','failed')))`,
    ).run();
    if (db.prepare("SELECT count(*) n FROM dispatches").get().n >= 20000)
      throw new Error("Delivery receipt capacity reached.");
    transaction(() => {
      const { job } = admit(event, conversation);
      db.prepare(
        "INSERT INTO dispatches(event,job,received) VALUES(?,?,unixepoch())",
      ).run(event.id, job ?? null);
    });
    return outcome(event.id);
  }

  // A control can preempt the requester's own model turn. It cannot cancel, clear,
  // or disclose another sender's work, even when both share a group conversation.
  function applyControl(job, route) {
    const session = getSession.get(job.thread);
    const prior = db
      .prepare(
        `SELECT id,state,actor FROM jobs WHERE thread=? AND rowid<? AND command IS NULL AND state IN ${PENDING}`,
      )
      .all(job.thread, job.rowid);
    const actor = actorOf(route);
    if (
      (session && session.actor !== actor) ||
      prior.some((row) => row.actor !== actor)
    ) {
      return "This command cannot change another sender's conversation.";
    }
    if (job.command === "/status")
      return prior.length
        ? "Pi has work in progress in this conversation."
        : "Pi is idle in this conversation.";
    const stoppingTurn = prior.some((row) => row.state === "running");
    if (prior.some((row) => row.state !== "queued" && row.state !== "running"))
      return "A reply is already being delivered and cannot be stopped.";
    for (const row of prior) {
      // A running turn may already have acted through a tool; never replay
      // it or report its effects as rolled back after an abort.
      mark.run(row.state === "running" ? "uncertain" : "canceled", row.id);
      active.get(row.id)?.controller.abort();
    }
    if (job.command === "/clear" || job.command === "/new") {
      delivery.clear(job);
      permissions.clear(job.thread);
      db.prepare("DELETE FROM conversation_sources WHERE thread=?").run(job.thread);
      db.prepare("DELETE FROM sessions WHERE thread=?").run(job.thread);
      return (
        "Conversation cleared. Your next message starts a new session." +
        (stoppingTurn ? " Work the stopped turn already did may remain." : "")
      );
    }
    if (stoppingTurn) return "Stopped. Work the turn already did may remain.";
    return prior.length ? "Stopped." : "Nothing is running.";
  }

  // Approval questions go to the conversation the turn is answering. Agent
  // tasks and sponsored group members have nobody who can approve.
  function permissionFor(job, source, turnSignal) {
    // Questions about a finished call go where its reply goes.
    const route = source.replyVia ?? source;
    if (
      route.channel === "a2a" ||
      route.channel === "external" ||
      route.channel === "call" ||
      route.channel === "computer" ||
      route.companion ||
      route.sponsored
    )
      return Object.assign(async () => "reject", { unattended: true });
    let prompts = 0;
    return async ({ key, summary }, hostSignal) => {
      // A turn waiting for a person does not hold up other conversations.
      const work = active.get(job.id);
      if (work) work.waiting += 1;
      schedule();
      try {
        return await ask({ key, summary }, hostSignal);
      } finally {
        if (work) work.waiting -= 1;
      }
    };
    function ask({ key, summary }, hostSignal) {
      return permissions.ask({
        conversation: askedIn(route),
        // What was said on a call is not that person's typed request, so an
        // earlier "always" does not carry into the turn that reports it.
        session: source.channel === "call" ? job.id : job.thread,
        actor: route.sender,
        mention: Boolean(route.group && route.groupReplyMode === "mention"),
        key,
        summary,
        signal: hostSignal
          ? AbortSignal.any([turnSignal, hostSignal])
          : turnSignal,
        timeoutMs:
          (config.permissionTimeoutS ?? DEFAULT_PERMISSION_TIMEOUT_S) * 1000,
        send: (prompt) =>
          reply(
            route,
            // The person must see the request exactly as it will run.
            boundedReply(
              route.channel,
              route.channel === "slack" ? literalSlack(prompt) : prompt,
              { verbatim: true },
            ),
            digest(job.id, "permission", ++prompts),
            client,
            identity,
          ),
      });
    }
  }

  // A finished call is followed up on the line it used: by text for a call
  // on the phone number, by iMessage for a call on the iMessage line.
  async function callFollowUp(route) {
    const target = {
      followUp: true,
      sender: route.sender,
      group: false,
      allowedSenders: config.allowedSenders ?? [],
      allowedRecipients: config.outbound?.allowedRecipients ?? [],
      groupReplyMode: "auto",
    };
    if (
      !recipientsAllowed(
        target,
        [route.sender],
        [identity.phoneNumber?.number, identity.imessageNumber?.number],
      )
    )
      return null;
    const direct = (conversations, number) =>
      conversations.find(
        (item) => item.isGroup !== true && item[number] === route.sender,
      );
    if (route.callOrigin === "dedicated_number") {
      if (!identity.phoneNumber?.number) return null;
      const existing = direct(
        await identity.listTextConversations({
          participants: [route.sender],
          includeGroups: false,
          limit: 200,
        }),
        "remotePhoneNumber",
      );
      return {
        ...target,
        channel: "sms",
        ...(existing ? { conversation: existing.id } : {}),
      };
    }
    if (
      !route.callOrigin?.endsWith("imessage_number") ||
      !identity.imessageEnabled
    )
      return null;
    const existing = direct(
      await identity.listIMessageConversations({
        participants: [route.sender],
        includeGroups: false,
      }),
      "remoteNumber",
    );
    return existing
      ? { ...target, channel: "imessage", conversation: existing.id }
      : null;
  }

  // Where the report of a finished call is answered, if anywhere.
  async function callTarget(route, contact) {
    if (!route.callOutbound) return callFollowUp(route);
    // Nobody in a conversation asked for this call, so nobody is answered.
    const requester = route.requester;
    if (!requester) return null;
    const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();
    const calledRequester =
      same(requester.sender, route.sender) ||
      Boolean(requester.person && requester.person === contact?.id);
    if (calledRequester) return callFollowUp(route);
    // Someone else was called: the answer goes back to where it was asked for.
    return {
      ...requester,
      allowedSenders: config.allowedSenders ?? [],
      allowedRecipients: config.outbound?.allowedRecipients ?? [],
      groupReplyMode: config.groupReplyMode ?? "auto",
    };
  }

  // Remember which conversation asked for a call, for the report that follows.
  function recordCall(callId, route) {
    if (
      !["email", "sms", "imessage", "whatsapp", "slack"].includes(
        route.channel,
      ) ||
      route.companion ||
      route.sponsored
    )
      return;
    const {
      memories: _memories,
      contact: _contact,
      deliveryContext: _delivery,
      media: _media,
      ...requester
    } = route;
    // Only a group's mention rule needs the words again.
    if (!route.group) requester.text = "";
    db.prepare(
      "INSERT OR REPLACE INTO placed_calls(call,thread,payload,placed) VALUES(?,?,?,unixepoch())",
    ).run(callId, route.thread, JSON.stringify({ ...requester, media: [] }));
  }

  async function processJob(job, signal) {
    const route = JSON.parse(job.payload);
    // Retries survive service restarts; the current owner's routing policy, not
    // a previous process's saved copy, must authorize delayed work and replies.
    const allowedSenders = config.allowedSenders ?? [];
    const allowedRecipients = config.outbound?.allowedRecipients ?? [];
    const changedSenders =
      JSON.stringify(allowedSenders) !==
      JSON.stringify(route.allowedSenders ?? []);
    route.allowedSenders = allowedSenders;
    route.allowedRecipients = allowedRecipients;
    route.groupReplyMode = config.groupReplyMode ?? "auto";
    if (route.replyVia) {
      route.replyVia.allowedSenders = allowedSenders;
      route.replyVia.allowedRecipients = allowedRecipients;
    }
    const matches = (list, value) =>
      list.some((entry) => entry.trim().toLowerCase() === value.toLowerCase());
    // The other party of a call this agent placed did not ask for anything.
    const admitted = route.callOutbound
      ? route.requester?.sender
      : route.sender;
    if (
      (route.channel === "slack" && !config.slackEnabled) ||
      (route.sponsored && config.companionResponseMode !== "relaxed") ||
      (route.channel !== "external" &&
        config.outbound?.approval === "allowlist" &&
        !allowedRecipients.length) ||
      (!route.sponsored &&
        route.channel !== "slack" &&
        route.channel !== "computer" &&
        allowedSenders.length &&
        admitted &&
        !matches(allowedSenders, admitted)) ||
      (route.channel === "a2a" &&
        allowedRecipients.length &&
        !allowedRecipients.includes(route.callerId) &&
        !matches(allowedRecipients, route.sender)) ||
      (job.state === "reply" &&
        route.companion?.activation &&
        changedSenders &&
        !(await beforeTurn(route, client, identity, { hasSession: true })))
    ) {
      mark.run("ignored", job.id);
      return;
    }
    if (job.state === "report") {
      await reportExternalFailure(route, client, identity);
      mark.run("failed", job.id);
      return;
    }
    let answer = job.answer;
    if (job.state === "queued") {
      let session = getSession.get(job.thread);
      if (route.requiresBackground && session && !existsSync(pathFor(session.revision))) session = undefined;
      if (
        (session?.sequence != null &&
          job.sequence != null &&
          job.sequence <= session.sequence) ||
        (route.channel !== "external" &&
          !(await beforeTurn(route, client, identity, {
            hasSession: Boolean(session),
          })))
      ) {
        if (!signal.aborted) mark.run("ignored", job.id);
        return;
      }
      if (signal.aborted) return;
      const mediaWait = db
        .prepare("SELECT deadline FROM media_wait WHERE job=?")
        .get(job.id);
      if (mediaWait) {
        if (waitsForTranscript(route) && Date.now() < mediaWait.deadline) {
          db.prepare("UPDATE jobs SET due=? WHERE id=?").run(
            Math.min(mediaWait.deadline, Date.now() + 5_000),
            job.id,
          );
          return;
        }
        db.prepare("DELETE FROM media_wait WHERE job=?").run(job.id);
      }
      // Only reading the source back can show that a text is a group message.
      // A group never shares the sender's one-to-one session.
      if (route.group && route.person) {
        route.person = null;
        route.memories = [];
        if (!route.requiresBackground) route.thread = route.conversationThread;
        db.prepare(
          "UPDATE jobs SET thread=?, actor=?, payload=? WHERE id=?",
        ).run(route.thread, route.sender, JSON.stringify(route), job.id);
        return;
      }
      const contact = route.requiresBackground ? null : await describeSender(route, resolveContact);
      if (signal.aborted) return;
      // The address book can know a sender the event did not name. Their
      // messages and commands belong to that person's one session.
      if (
        !route.person &&
        !route.requester &&
        contact?.id &&
        !route.group &&
        !route.companion &&
        ["email", "sms", "imessage", "whatsapp", "call"].includes(route.channel)
      ) {
        route.person = contact.id;
        route.thread = digest("contact", route.person);
        db.prepare(
          "UPDATE jobs SET thread=?, actor=?, payload=? WHERE id=? AND state='queued'",
        ).run(route.thread, route.person, JSON.stringify(route), job.id);
        return;
      }
      if (job.command && route.noControls) {
        mark.run("ignored", job.id);
        return;
      }
      if (job.command) {
        transaction(() => {
          answer = applyControl(job, route);
          saveAnswer.run(answer, JSON.stringify(route), job.id);
        });
        if (session && !getSession.get(job.thread))
          rmSync(pathFor(session.revision), { force: true });
      } else {
        if (route.requiresBackground === undefined) route.contact = contact;
        if (route.group) route.memories = [];
        if (route.channel === "call") {
          if (!route.replyVia) {
            const found = await callTarget(route, contact);
            if (signal.aborted) return;
            if (found) route.replyVia = found;
          }
          // A caller with no contact continues in the conversation that
          // their answer to the follow-up will arrive in.
          const target = route.replyVia;
          if (
            !route.requiresBackground &&
            target?.followUp &&
            target.conversation &&
            !route.person &&
            !route.requester &&
            route.thread !== lineThread(target)
          ) {
            route.thread = lineThread(target);
            db.prepare(
              "UPDATE jobs SET thread=?, payload=? WHERE id=? AND state='queued'",
            ).run(route.thread, JSON.stringify(route), job.id);
            return;
          }
        }
        let refreshBackground;
        const sources = route.requiresBackground && turn === runPiTurn
          ? await sessionSources(db, job, session && pathFor(session.revision))
          : undefined;
        if (signal.aborted || closed) return;
        if (route.requiresBackground) {
          try {
            if (!config.localDelivery || !route.backgroundRef)
              throw new Error("Conversation source unavailable.");
            const sdk = "@inkbox/sdk/conversation";
            const { refreshConversation } = await import(sdk);
            const reference = route.backgroundRef;
            const refresh = () => refreshConversation(identity, process.env.INKBOX_HOSTED_ACTIVATION_ID, { reference });
            const prepare = (event) => persistentConversation(event, identity.id, config.contactMemories, sources);
            const fresh = await refresh();
            const current = await prepare(fresh);
            if (signal.aborted || closed) return;
            const thread = digest("conversation", current.session_key, route.conversationThread);
            if (thread !== job.thread) {
              // Access changed while waiting. Acquire the new lane before opening a transcript.
              route.thread = thread;
              db.prepare("UPDATE jobs SET thread=?,payload=? WHERE id=? AND state='queued'")
                .run(thread, JSON.stringify(route), job.id);
              return;
            }
            // A tool can run for long enough for access or contact data to change.
            // Never put a snapshot in the child process's turn description.
            const sessionKey = current.session_key;
            refreshBackground = async () => {
              if (signal.aborted || closed) return;
              const latest = await prepare(await refresh());
              if (!signal.aborted && !closed && latest.session_key === sessionKey) return latest.context;
            };
            if (route.channel === "slack" || route.channel === "a2a")
              route.historySource = fresh.hosted_delivery.conversation.live_ids[0];
          } catch (error) {
            if (signal.aborted || closed) return;
            // No native work has started. Keep the reference, never the
            // projection, and do not send a refusal on stale authority.
            const kind = ["invalid", "revoked", "unsupported"].includes(error?.kind)
              ? error.kind : "transient";
            const deadline = route.refreshDeadline ?? Date.now() + 60 * 60_000;
            const attempt = (route.refreshAttempts ?? 0) + 1;
            const retryable =
              kind !== "revoked" &&
              Date.now() < deadline && (route.channel === "a2a" || kind !== "invalid");
            transaction(() => {
              recordFailure(job.id, attempt, "conversation-" + kind);
              if (retryable) {
                const delay = RETRIES[Math.min(attempt - 1, RETRIES.length - 1)];
                // Preserve the separate retry budget for launching Pi.
                db.prepare(
                  "UPDATE jobs SET due=?,payload=? WHERE id=? AND state='queued'",
                ).run(
                  Date.now() + delay,
                  JSON.stringify({
                    ...JSON.parse(job.payload),
                    refreshDeadline: deadline,
                    refreshAttempts: attempt,
                  }),
                  job.id,
                );
              } else if (route.channel === "a2a") {
                // A newer caller message can race even a successful task GET.
                saveAnswer.run(FAILED_TASK, JSON.stringify({ ...JSON.parse(job.payload), guardFailure: true }), job.id);
              } else {
                mark.run("failed", job.id);
              }
            });
            return;
          }
          if (signal.aborted || closed) return;
          if (route.refreshAttempts) {
            db.prepare("DELETE FROM diagnostics WHERE job=? AND category LIKE 'conversation-%'").run(job.id);
            delete route.refreshAttempts;
            delete route.refreshDeadline;
          }
        }
        const notes = delivery.unread(job);
        route.deliveryContext = describeDelivery(notes);
        const file = pathFor(job.id);
        // A crash mid-turn never becomes the starting point for a retry.
        if (session) copyFileSync(pathFor(session.revision), file);
        else rmSync(file, { force: true });
        // A turn can act through its tools before Pi exits. Never replay it
        // from the pre-turn transcript after an interrupted process.
        if (
          (route.channel !== "external" || config.yolo) &&
          !db
            .prepare(
              "UPDATE jobs SET state='running' WHERE id=? AND state='queued'",
            )
            .run(job.id).changes
        )
          return;
        answer = await turn(
          turnConfig,
          route,
          file,
          signal,
          permissionFor(job, route, signal),
          {
            placedCall: (callId) => recordCall(callId, route),
            refreshBackground,
            directReply(receipt) {
              if (!answersCurrentMessage(receipt, route)) return;
              if (receipt.id) job.sentEmail ??= receipt;
              else if (receipt.rejected) job.privateReplyRejected = true;
              else job.uncertainReply = true;
            },
            sentEmail(receipt) {
              if (answersEmail(receipt, route, identity.mailbox?.id))
                job.sentEmail ??= receipt;
            },
          },
        );
        if (signal.aborted) return;
        if ((job.uncertainReply || job.privateReplyRejected) && !job.sentEmail) answer = "[SILENT]";
        if (route.channel === "a2a") parseA2AOutcome(answer);
        flush(file);
        flush(dir);
        transaction(() => {
          // A tool may have sent a different body than Pi's final summary.
          sources?.commit(file, route, matchesEmailBody(job.sentEmail, answer) ? answer : undefined);
          // Persist the receipt with the reply stage so restart cannot resend.
          if (job.sentEmail) route.sentEmailId = job.sentEmail.id;
          if (route.channel === "slack" && !route.companion && route.group)
            db.prepare("INSERT OR IGNORE INTO slack_engagement(thread) VALUES(?)").run(route.conversationThread);
          delivery.seen(notes);
          delete route.deliveryContext;
          delete route.contact;
          const who = actorOf(route);
          const actor = !session || session.actor === who ? who : null;
          db.prepare(
            "INSERT OR REPLACE INTO sessions(thread,revision,actor,sequence) VALUES(?,?,?,?)",
          ).run(route.thread, job.id, actor, job.sequence);
          saveAnswer.run(answer, JSON.stringify(route), job.id);
        });
        if (session) rmSync(pathFor(session.revision), { force: true });
      }
    }
    if (closed || signal.aborted) return;
    // A finished call is answered on the line it used.
    const destination = route.replyVia ?? route;
    if (["external", "call", "computer"].includes(destination.channel)) {
      // A capture turn has no conversation to answer; the agent acted through tools.
      db.prepare("UPDATE jobs SET state='done', payload=NULL WHERE id=?").run(
        job.id,
      );
      return;
    }
    let result = route.sentEmailId ? { id: route.sentEmailId } : undefined;
    if (!result && answer.trim() && answer.trim() !== "[SILENT]") {
      // The task GET is safe to repeat. Journal the non-idempotent
      // transition only when the sender is ready to submit it.
      let sending = false;
      const beforeTaskSend = () => {
        db.prepare("UPDATE jobs SET state='sending' WHERE id=?").run(job.id);
        sending = true;
      };
      try {
        // Custom senders may submit as soon as they are invoked.
        if (route.channel === "a2a" && reply !== sendReply) beforeTaskSend();
        result = await reply(
          destination,
          boundedReply(
            destination.channel,
            !job.command &&
              ["sms", "imessage", "whatsapp"].includes(destination.channel)
              ? stripMarkdown(answer)
              : answer,
          ),
          job.id,
          client,
          identity,
          beforeTaskSend,
        );
      } catch (error) {
        if (!sending) throw error;
        db.prepare("UPDATE jobs SET state='uncertain' WHERE id=?").run(job.id);
        recordFailure(
          job.id,
          job.attempts + 1,
          failureCategory(error, "reply-delivery"),
        );
        return;
      }
    }
    transaction(() => {
      let state = result?.skipped ? "ignored" : "done";
      if (
        result?.id &&
        ["email", "sms", "imessage", "whatsapp"].includes(destination.channel)
      ) {
        db.prepare(
          "INSERT OR REPLACE INTO outbound(channel,message,job) VALUES(?,?,?)",
        ).run(destination.channel, result.id, job.id);
        if (route.requiresBackground)
          db.prepare("UPDATE conversation_sources SET source=? WHERE job=? AND direction='outbound'")
            .run(digest(result.id), job.id);
        delivery.bind(job.id, destination.channel, result.id);
        state =
          db
            .prepare("SELECT state FROM notices WHERE channel=? AND message=?")
            .get(destination.channel, result.id)?.state ?? "done";
      }
      // The refusal reply was sent, but the turn itself still failed.
      if (route.refused && state === "done") state = "failed";
      mark.run(state, job.id);
    });
  }

  function recordFailure(id, attempt, category, detail) {
    db.prepare(
      "INSERT OR REPLACE INTO diagnostics(job, attempt, category) VALUES(?,?,?)",
    ).run(id, attempt, category);
    logger.error(
      "Inkbox Pi job failed:",
      id,
      "attempt",
      attempt,
      category,
      ...(detail ? [detail] : []),
    );
  }

  function retry(job, signal, error) {
    // Pi never took up the turn, so nothing can have run: it is queued again,
    // also when the gateway is shutting down. A stopped turn is no longer
    // running and stays stopped.
    if (!job.sentEmail && !job.uncertainReply && error?.started === false)
      db.prepare(
        "UPDATE jobs SET state='queued' WHERE id=? AND state='running'",
      ).run(job.id);
    if (signal.aborted) return;
    const { attempts, state } = db
      .prepare("SELECT attempts,state FROM jobs WHERE id=?")
      .get(job.id);
    const category = failureCategory(
      error,
      state === "reply" ? "reply-delivery" : "event-processing",
    );
    recordFailure(job.id, attempts + 1, category, error?.detail);
    // A refusal for account reasons cannot succeed on retry; tell the sender why.
    const refusal = !job.uncertainReply && ["queued", "running"].includes(state) && error?.refusal;
    if (typeof refusal === "string") {
      const route = JSON.parse(job.payload);
      const destination = (route.replyVia ?? route).channel;
      if (!["external", "call", "computer"].includes(destination)) {
        saveAnswer.run(
          route.channel === "a2a"
            ? JSON.stringify({ intent: "fail", text: refusal })
            : refusal,
          JSON.stringify({ ...route, refused: true, sentEmailId: job.sentEmail?.id }),
          job.id,
        );
        rmSync(pathFor(job.id), { force: true });
        return;
      }
    }
    if (state === "running") {
      const channel = JSON.parse(job.payload).channel;
      if (channel === "a2a") {
        // Report the unsuccessful turn to the caller; task ownership and
        // current state are checked again before this transition is sent.
        saveAnswer.run(FAILED_TASK, job.payload, job.id);
        return;
      }
      if (channel === "external") {
        db.prepare(
          "UPDATE jobs SET state='report',attempts=0,due=0 WHERE id=?",
        ).run(job.id);
        rmSync(pathFor(job.id), { force: true });
        return;
      }
      db.prepare("UPDATE jobs SET state='failed' WHERE id=?").run(job.id);
      rmSync(pathFor(job.id), { force: true });
      logger.error("Inkbox Pi turn did not finish and was not rerun:", job.id);
      return;
    }
    const status = error?.statusCode;
    const permanent =
      error?.permanent === true ||
      (Number.isInteger(status) &&
        status >= 400 &&
        status < 500 &&
        ![408, 409, 425, 429].includes(status));
    if (!permanent && attempts < RETRIES.length) {
      db.prepare("UPDATE jobs SET attempts=attempts+1,due=? WHERE id=?").run(
        Date.now() + RETRIES[attempts],
        job.id,
      );
    } else if (
      state === "queued" &&
      JSON.parse(job.payload).channel === "a2a"
    ) {
      // Report the unsuccessful turn to the caller; task ownership and current
      // state are checked again before the gateway submits this transition.
      saveAnswer.run(FAILED_TASK, job.payload, job.id);
    } else if (
      job.state !== "report" &&
      JSON.parse(job.payload).channel === "external"
    ) {
      db.prepare(
        "UPDATE jobs SET state='report',attempts=0,due=0 WHERE id=?",
      ).run(job.id);
    } else {
      db.prepare("UPDATE jobs SET state='failed' WHERE id=?").run(job.id);
      logger.error("Inkbox Pi delivery needs attention:", job.id);
    }
  }

  // An older pending turn blocks its thread, not unrelated conversations. A control
  // has a dedicated lane per thread; when two controls race they run in order.
  const ready =
    db.prepare(`SELECT j.rowid,j.* FROM jobs j WHERE j.state IN ('queued','reply','report') AND j.due<=?
    AND (NOT EXISTS(SELECT 1 FROM jobs earlier WHERE earlier.thread=j.thread AND earlier.state IN ${PENDING}
      AND ((j.command IS NOT NULL AND earlier.command IS NOT NULL AND earlier.rowid<j.rowid) OR
       (j.command IS NULL AND (earlier.command IS NOT NULL AND earlier.rowid<j.rowid OR
        earlier.command IS NULL AND (CASE WHEN j.sequence IS NOT NULL AND earlier.sequence IS NOT NULL AND j.sequence!=earlier.sequence
          THEN earlier.sequence<j.sequence ELSE earlier.rowid<j.rowid END))))))
    ORDER BY j.command IS NULL, j.rowid`);

  function schedule() {
    if (closed || paused) return;
    clearTimeout(timer);
    timer = setTimeout(pump, 0);
  }
  function pump() {
    if (closed) return;
    try {
      for (const job of ready.all(Date.now())) {
        if (active.has(job.id)) continue;
        const workers = [...active.values()];
        const busy = workers.filter((w) => !w.waiting).length;
        if (busy >= CONCURRENCY + 1 || (!job.command && busy >= CONCURRENCY))
          continue;
        if (
          workers.some(
            (w) => w.thread === job.thread && (!job.command || w.command),
          )
        )
          continue;
        const controller = new AbortController();
        const promise = processJob(job, controller.signal)
          .catch((error) => retry(job, controller.signal, error))
          .catch(done.reject)
          .finally(() => {
            active.delete(job.id);
            schedule();
          });
        active.set(job.id, {
          thread: job.thread,
          command: job.command,
          controller,
          promise,
          waiting: 0,
        });
      }
      if (!closed) {
        timer = setTimeout(pump, 1_000);
        if (
          !db
            .prepare(`SELECT 1 FROM jobs WHERE state IN ${PENDING} LIMIT 1`)
            .get()
        )
          timer.unref();
      }
    } catch (error) {
      done.reject(error);
    }
  }
  schedule();
  return {
    start() {
      paused = false;
      schedule();
    },
    acceptVerified,
    dispatch: (event) => dispatch(event),
    dispatchConversation,
    outcome,
    quarantine(eventId) {
      if (outcome(eventId) === "pending")
        throw new Error("Delivery still has active work.");
      db.prepare("UPDATE dispatches SET quarantined=1 WHERE event=?").run(
        eventId,
      );
    },
    activity() {
      const counts = { pending: 0, uncertain: 0 };
      for (const row of db
        .prepare(
          "SELECT j.state, count(*) n FROM dispatches d JOIN jobs j ON j.id=d.job WHERE d.quarantined=0 GROUP BY j.state",
        )
        .all()) {
        if (PENDING_STATES.includes(row.state)) counts.pending += row.n;
        else if (row.state === "uncertain") counts.uncertain += row.n;
      }
      return counts;
    },
    eventState(eventId) {
      return (
        db
          .prepare(
            "SELECT state FROM jobs JOIN receipts ON receipts.job=jobs.id WHERE receipts.event=?",
          )
          .get(eventId)?.state ?? "unknown"
      );
    },
    lastFailure(eventId) {
      return (
        db
          .prepare(
            "SELECT category,attempt FROM diagnostics JOIN receipts ON diagnostics.job=receipts.job WHERE event=?",
          )
          .get(eventId) ?? null
      );
    },
    eventResult(eventId) {
      return (
        db
          .prepare(
            "SELECT answer FROM jobs JOIN receipts ON receipts.job=jobs.id WHERE receipts.event=? AND state='done'",
          )
          .get(eventId)?.answer ?? null
      );
    },
    failed: done.promise,
    close() {
      if (!closeTask) {
        closed = true;
        clearTimeout(timer);
        for (const work of active.values()) work.controller.abort();
        closeTask = Promise.allSettled(
          [...active.values()].map((work) => work.promise),
        ).then(() => {
          db.close();
          owner.close();
        });
      }
      return closeTask;
    },
  };
}
