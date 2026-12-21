import { createHash } from "node:crypto";

export const BACKGROUND_TITLE = "Inkbox conversation context";
export const PERMISSION_TITLE = "Inkbox permission";
const SUMMARY_LIMIT = 1200;

// Shown to a person in a chat: keep line breaks, drop control and
// direction-override characters that could rearrange the surrounding text.
const printable = (text) =>
  text
    .replace(
      /[\u0000-\u0009\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g,
      " ",
    )
    .trim();

// The whole key decides what an "always" covers. A long one is shortened
// with a digest of all of it, so two long keys never share a grant.
const boundedKey = (key) =>
  key.length <= 500
    ? key
    : key.slice(0, 436) + createHash("sha256").update(key).digest("hex");

export function permissionRequest(key, summary) {
  return JSON.stringify({ key, summary });
}

/** The approval a permission dialog asks for, bounded for a person to read. */
export function parsePermission(placeholder) {
  const request = JSON.parse(placeholder);
  const summary =
    typeof request?.summary === "string" ? printable(request.summary) : "";
  if (typeof request?.key !== "string" || !request.key || !summary)
    throw new Error("Invalid permission request.");
  // Say so when the person cannot see everything they would approve.
  const hidden = summary.length - SUMMARY_LIMIT;
  return {
    key: boundedKey(request.key),
    summary:
      hidden > 0
        ? summary.slice(0, SUMMARY_LIMIT) +
          "… [" +
          hidden +
          " more characters not shown]"
        : summary,
  };
}

/**
 * Drives one Pi turn over RPC. Handle context requests locally and forward
 * only this package's permission questions to the conversation.
 */
export function createTurnRpc(stdin, signal, askPermission, refreshBackground) {
  const promptId = "inkbox-turn";
  let accepted = false;
  let settled = false;

  function send(record) {
    if (!signal.aborted && stdin.writable && !stdin.writableEnded)
      stdin.write(JSON.stringify(record) + "\n");
  }
  async function handleDialog(event) {
    const response = { type: "extension_ui_response", id: event.id };
    // The gateway extension uses a private RPC round trip, never a user prompt.
    if (event.method === "input" && event.title === BACKGROUND_TITLE) {
      try {
        const value = await refreshBackground?.();
        if (value) return send({ ...response, value });
      } catch {
        // A failed refresh leaves this request without background.
      }
      return send({ ...response, cancelled: true });
    }
    if (
      event.method !== "input" ||
      event.title !== PERMISSION_TITLE ||
      !askPermission
    )
      return send({ ...response, cancelled: true });
    try {
      const answer = await askPermission(
        parsePermission(event.placeholder),
        signal,
      );
      send({
        ...response,
        value:
          answer === "once" || answer === "always"
            ? "allow"
            : answer === "timeout"
              ? "timeout"
              : "deny",
      });
    } catch {
      send({ ...response, cancelled: true });
    }
  }
  return {
    start(message) {
      send({ id: promptId, type: "prompt", message });
    },
    handle(event) {
      if (
        event.type === "extension_ui_request" &&
        typeof event.id === "string" &&
        !signal.aborted
      ) {
        if (["confirm", "input", "select", "editor"].includes(event.method))
          void handleDialog(event);
      } else if (
        event.type === "response" &&
        event.id === promptId &&
        event.command === "prompt"
      ) {
        if (!event.success || event.data?.disposition !== "started")
          throw Object.assign(
            new Error("Pi did not start the requested turn."),
            {
              piError: typeof event.error === "string" ? event.error : "",
            },
          );
        accepted = true;
      } else if (event.type === "agent_settled") {
        settled = true;
      }
      if (accepted && settled && !stdin.writableEnded) stdin.end();
    },
    started() {
      return accepted;
    },
    completed() {
      return accepted && settled;
    },
  };
}
