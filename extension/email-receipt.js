import { createHash } from "node:crypto";

// The native tool result is journaled. Do not copy mail bodies, raw parent
// headers or recipient lists into its details.
const fingerprint = (...fields) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const audience = (addresses) =>
  [...new Set(addresses.map((s) => s.trim().toLowerCase()))].sort();

export function emailReceipt(message, request) {
  if (
    message.direction !== "outbound" ||
    !["queued", "sent", "delivered"].includes(message.status) ||
    !message.id ||
    !message.mailboxId ||
    !message.toAddresses?.length
  )
    return;
  const recipients = audience([...message.toAddresses, ...(message.ccAddresses ?? [])]);
  return {
    id: message.id,
    thread: message.threadId && fingerprint(message.mailboxId, message.threadId, recipients),
    parent: request.inReplyToMessageId &&
      fingerprint(message.mailboxId, request.inReplyToMessageId.trim(), recipients),
    body: request.bodyText && fingerprint(request.bodyText.trim()),
  };
}

export function answersEmail(receipt, route, mailboxId) {
  if (route.channel !== "email" || !mailboxId || !receipt?.id) return false;
  const reply = route.companionReply;
  const recipients = audience(reply
    ? [...(reply.to ?? []), ...(reply.cc ?? [])]
    : route.replyRecipients ?? []);
  if (!recipients.length) return false;
  // Use the API's resolved thread. An explicit parent can also point to the
  // current message by stored ID or RFC Message-ID even if threading split.
  // A private answer must reference this exact message. A thread match alone could be a side conversation.
  if (!reply && route.sender) {
    const sender = audience([route.replyAddress || route.sender]);
    if ([route.message, route.rfcMessageId].some((id) =>
      id && receipt.parent === fingerprint(mailboxId, id, sender))) return true;
  }
  const key = (value) => fingerprint(mailboxId, value, recipients);
  if (receipt.thread === key(route.conversation)) return true;
  const parent = reply?.replyToMessageId ?? route.message;
  return receipt.parent === key(parent) ||
    (parent === route.message && !!route.rfcMessageId && receipt.parent === key(route.rfcMessageId));
}

export const matchesEmailBody = (receipt, answer) =>
  !receipt || receipt.body === fingerprint(answer.trim());

export function directReplyReceipt(parent, result) {
  if (typeof parent !== "string" || !parent) return;
  const sent = result?.structuredContent;
  const confirmed = !result?.isError && sent?.direction === "outbound" &&
    !sent.is_blocked && typeof sent.id === "string" && sent.id;
  return {
    source: fingerprint(parent.toLowerCase()),
    id: confirmed || undefined,
  };
}

export function answersCurrentMessage(receipt, route) {
  return route.channel === "email" && !route.companionReply && !!route.message &&
    receipt?.source === fingerprint(route.message.toLowerCase());
}
