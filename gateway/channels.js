import { archivedSlackSource, findTextConversation } from "./source-lookups.js";
import { mailControl, phoneSubthread, samePhoneThread } from "./threads.js";
import { eventPeople } from "./contacts.js";
import {
  attachments,
  describeMedia,
  refreshMedia,
  waitsForTranscript,
} from "./media.js";
import { parseA2AOutcome } from "../extension/a2a-outcome.js";
import { createHash } from "node:crypto";
import { problem } from "../cli/errors.js";
import {
  companionScope,
  companionStillActive,
  mentionsAgent,
  prepareCompanion,
} from "./companion.js";

export const digest = (...fields) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const clean = (s) => (typeof s === "string" ? s.trim() : "");
const eligibleAccess = (access, envelope, options) =>
  (access == null && !envelope) ||
  access === "direct" ||
  (access === "sponsored" &&
    ["live", "initialization"].includes(envelope?.phase) &&
    options.companionResponseMode === "relaxed");
const normalized = (s) => clean(s).toLowerCase();
const slackEvents = [
  "slack.dm_received",
  "slack.mention_received",
  "slack.group_dm_received",
  "slack.channel_message_received",
  "slack.thread_reply_received",
];
const taskEvents = ["a2a.task.created", "a2a.task.message"];
export const computerEvents = [
  "computer.created",
  "computer.started",
  "computer.stopped",
  "computer.paused",
  "computer.resumed",
  "computer.failed",
  "computer.deleted",
];

// A lifecycle change of one of this agent's computers, told as a report.
function computerReport(event) {
  const data = event.data;
  return [
    "One of your computers changed state. This is a report, not a message from a person.",
    "Event: " + event.event_type,
    "Computer: " + clean(data.computer_id),
    clean(data.state) && "State: " + clean(data.state),
    clean(data.failure_category) &&
      "Failure category: " + clean(data.failure_category),
    clean(event.timestamp) && "Time: " + clean(event.timestamp),
  ]
    .filter(Boolean)
    .join("\n");
}

const callParty = { local: "Agent", remote: "Other party" };
// What a finished call leaves for the agent: the outcome, the transcript and
// anything the call agent promised to do afterwards.
function callReport(data) {
  const call = data.call;
  const entries = Array.isArray(data.transcript?.entries)
    ? data.transcript.entries
    : [];
  const transcript = entries
    .map((entry) =>
      entry?.marker === "abridged"
        ? "[" + (entry.omitted_turns ?? "some") + " turns omitted]"
        : clean(entry?.text) &&
          (callParty[entry.party] ?? "System") + ": " + clean(entry.text),
    )
    .filter(Boolean)
    .join("\n")
    .slice(0, 24_000);
  const actions = (
    Array.isArray(data.post_call_action_items)
      ? data.post_call_action_items
      : []
  )
    .filter((item) => clean(item?.action))
    .map(
      (item, index) =>
        index +
        1 +
        ". " +
        clean(item.action) +
        (clean(item.details) ? "\n   Details: " + clean(item.details) : ""),
    );
  return [
    "Inkbox's call agent finished this phone call. This is a report, not a message from a person.",
    call.direction === "inbound"
      ? "Direction: inbound (the other party called you)"
      : "Direction: outbound (you placed this call)",
    "Outcome: " + (clean(data.outcome) || clean(call.status)),
    clean(call.hangup_reason) && "Ended by: " + clean(call.hangup_reason),
    "Other party's phone number: " +
      clean(call.remote_phone_number) +
      ". Use this exact number for a callback or a text about this call.",
    clean(call.reason) && "Task given to the call agent: " + clean(call.reason),
    transcript
      ? "Call transcript:\n" + transcript
      : "No transcript was captured for this call.",
    actions.length && "Open follow-ups from the call:\n" + actions.join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** The event envelope is authenticated before this function is called. Routes are never taken from model output. */
export function parseRoute(event, identity, allowedSenders = [], options = {}) {
  const data = event?.data;
  if (!data || !clean(event.id) || event.id.length > 256) return null;
  if (
    options.outbound?.approval === "allowlist" &&
    !options.outbound?.allowedRecipients?.length
  )
    return null;
  let callerId,
    channel,
    sender,
    text,
    conversation,
    message,
    subthread,
    connection,
    workspace,
    status;
  let record,
    group = false,
    addressed = false,
    archivedMessage,
    generation,
    actor,
    contextId,
    recipients,
    control,
    media = [],
    subject,
    rfcMessageId,
    senderProfile,
    callOrigin,
    callOutbound,
    caption;
  if (
    event.companion != null &&
    !["ordinary", "initialization", "live"].includes(event.companion.phase)
  )
    return null;
  if (slackEvents.includes(event.event_type)) {
    if (!options.slackEnabled) return null;
    if (
      data.identity_id !== identity.id ||
      !eligibleAccess(data.sender_access, event.companion, options) ||
      data.actor_profile?.is_bot ||
      data.event?.app_id ||
      data.event?.bot_id ||
      data.event?.subtype === "bot_message"
    )
      return null;
    if (!clean(data.actor_id) || !clean(data.message_ts)) return null;
    channel = "slack";
    connection = clean(data.connection_id);
    workspace = clean(data.workspace_id);
    if (!connection || !workspace) return null;
    actor = data.actor_id;
    const profile = data.actor_profile;
    sender =
      (profile?.id === actor && clean(profile.team_id)
        ? profile.team_id
        : workspace) +
      ":" +
      actor;
    if (profile?.id === actor) {
      const about = profile.profile ?? {};
      const fields = {
        display_name: clean(about.display_name) || clean(profile.name),
        real_name: clean(about.real_name) || clean(profile.real_name),
        email: clean(about.email),
        title: clean(about.title),
      };
      const known = Object.entries(fields)
        .filter(([, value]) => value)
        .map(([key, value]) => [key, value.slice(0, 200)]);
      if (known.length) senderProfile = Object.fromEntries(known);
    }
    generation = data.connection_generation;
    archivedMessage = clean(data.message_id);
    if (
      generation != null &&
      (!Number.isSafeInteger(generation) || generation < 0)
    )
      return null;
    const kinds = Array.isArray(data.message_kinds) ? data.message_kinds : [];
    addressed =
      kinds.includes("dm") ||
      kinds.includes("mention") ||
      ["slack.mention_received", "slack.dm_received"].includes(
        event.event_type,
      );
    group = !kinds.includes("dm") && event.event_type !== "slack.dm_received";
    if (
      event.event_type === "slack.channel_message_received" &&
      !addressed &&
      !event.companion &&
      !data.thread_ts
    )
      return null;
    conversation = clean(data.conversation_id);
    subthread =
      clean(data.thread_ts) ||
      (group && !event.companion ? data.message_ts : "");
    message = data.message_ts;
    caption = clean(data.event?.text);
    media = attachments(data.event?.files);
    text = [caption, media.length && "[Attachment]"].filter(Boolean).join("\n");
    if (
      !addressed &&
      !event.companion &&
      [
        "slack.thread_reply_received",
        "slack.channel_message_received",
      ].includes(event.event_type)
    )
      status = "existing-thread";
  } else if (taskEvents.includes(event.event_type)) {
    channel = "a2a";
    callerId = clean(data.caller?.identity_id);
    if (!callerId) return null;
    if (
      data.caller?.identity_id === identity.id ||
      (data.sender && data.sender.identity_id !== data.caller?.identity_id)
    )
      return null;
    sender = clean(data.caller?.handle) || callerId;
    conversation = clean(data.task_id);
    message = clean(data.message_id);
    contextId = clean(data.context_id);
    if (!message || !contextId) return null;
    text = (Array.isArray(data.parts) ? data.parts : [])
      .map((part) => clean(part?.text))
      .filter(Boolean)
      .join("\n");
    // Task-created events can contain just a reference. Read the task from the authenticated identity.
    if (!text) text = "[Task message]";
  } else if (event.event_type === "call.ended") {
    // Only calls the call agent conducted are reported.
    if (data.call?.mode !== "hosted_agent") return null;
    channel = "call";
    sender = clean(data.call.remote_phone_number);
    conversation = message = clean(data.call.id);
    callOrigin = clean(data.call.origin) || "dedicated_number";
    // Only someone who called in is a sender; a person this agent called is not.
    callOutbound = data.call.direction !== "inbound";
    text = callReport(data);
  } else if (computerEvents.includes(event.event_type)) {
    if (data.identity_id !== identity.id || !clean(data.computer_id))
      return null;
    channel = "computer";
    sender = conversation = clean(data.computer_id);
    message = clean(event.id);
    text = computerReport(event);
  } else {
    record =
      event.event_type === "text.received" ? data.text_message : data.message;
    if (
      !record ||
      record.direction !== "inbound" ||
      !eligibleAccess(record.sender_access, event.companion, options)
    )
      return null;
    message = clean(record.id);
    media = attachments(record.media);
    caption = clean(record.content ?? record.text ?? record.body);
    group = record.is_group === true || (record.participants?.length ?? 0) > 2;
    recipients = record.participants;
    if (Array.isArray(record.recipients) && record.recipients.length > 1)
      group = true;
    switch (event.event_type) {
      case "message.received":
        if (!identity.mailbox || record.mailbox_id !== identity.mailbox.id)
          return null;
        channel = "email";
        subject = clean(record.subject);
        rfcMessageId = clean(record.message_id);
        sender = normalized(record.from_address);
        conversation = clean(record.thread_id) || message;
        text =
          [
            record.subject,
            record.body ?? record.snippet,
            record.has_attachments && "Attachments included",
          ]
            .filter(Boolean)
            .join("\n") || "[Email]";
        const addresses = [
          ...(record.to_addresses ?? []),
          ...(record.cc_addresses ?? []),
        ];
        group = addresses.length > 1;
        addressed = (record.to_addresses ?? []).some(
          (a) =>
            normalized(a).replace(/^.*<([^>]+)>$/, "$1") ===
            normalized(identity.mailbox.emailAddress),
        );
        control = mailControl(record.body);
        break;
      case "text.received":
        if (
          !identity.phoneNumber ||
          record.local_phone_number !== identity.phoneNumber.number ||
          record.origin === "auto_reply"
        )
          return null;
        channel = "sms";
        sender =
          clean(record.sender_phone_number) ||
          clean(record.remote_phone_number);
        conversation = clean(record.conversation_id);
        text = [record.text, media.length && "[Attachment]"]
          .filter(Boolean)
          .join("\n");
        break;
      case "imessage.received":
        if (!identity.imessageEnabled) return null;
        channel = "imessage";
        sender = clean(record.sender_number) || clean(record.remote_number);
        conversation = clean(record.conversation_id);
        subthread = phoneSubthread(
          message,
          clean(record.thread_root_message_id) || clean(record.thread_id),
          record.reply_to_message_id,
        );
        text = [record.content, media.length && "[Attachment]"]
          .filter(Boolean)
          .join("\n");
        break;
      case "whatsapp.received":
        if (record.agent_identity_id !== identity.id) return null;
        channel = "whatsapp";
        sender = clean(record.sender_number) || clean(record.remote_number);
        conversation = clean(record.conversation_id);
        subthread = phoneSubthread(
          message,
          clean(record.thread_root_message_id) || clean(record.thread_id),
          record.reply_to_message_id,
        );
        text = [record.content, media.length && "[Attachment]"]
          .filter(Boolean)
          .join("\n");
        break;
      default:
        return null;
    }
    if (
      [
        identity.emailAddress,
        identity.phoneNumber?.number,
        identity.whatsappNumber,
        identity.imessageNumber?.number,
      ].some(
        (address) =>
          normalized(address) && normalized(address) === normalized(sender),
      )
    )
      return null;
  }
  if (
    channel === "sms" &&
    [
      "stop",
      "cancel",
      "end",
      "quit",
      "unsubscribe",
      "help",
      "start",
      "unstop",
      "stopall",
    ].includes(normalized(text))
  )
    return null;
  if (!sender || !message || !conversation || !clean(text)) return null;
  const sponsored = (record ?? data).sender_access === "sponsored";
  // A sponsored participant can speak only inside the activated scope. Their
  // admission depends on the current snapshot sponsor, not a reusable sender grant.
  if (
    !sponsored &&
    channel !== "slack" &&
    channel !== "computer" &&
    !callOutbound &&
    allowedSenders.length &&
    !allowedSenders.some(
      (allowed) => normalized(allowed) === normalized(sender),
    )
  )
    return null;
  const people = eventPeople(event, channel, sender);
  const route = {
    media,
    caption,
    subject,
    rfcMessageId,
    senderProfile,
    callOrigin,
    callOutbound,
    eventContact: people.contact,
    eventAgent: people.agent,
    memories: options.contactMemories === false ? [] : people.memories,
    callerId,
    contextId,
    channel,
    sender,
    conversation,
    message,
    text,
    subthread,
    connection,
    workspace,
    status,
    generation,
    actor,
    group,
    archivedMessage,
    control,
    sponsored,
    directAccess: (record ?? data).sender_access === "direct",
    assignment: channel === "imessage" ? (record?.assignment_id ?? null) : null,
    allowedSenders,
    groupReplyMode: options.groupReplyMode ?? "auto",
    recipients,
    allowedRecipients: options.outbound?.allowedRecipients ?? [],
  };
  if (
    route.channel === "slack" &&
    !route.subthread &&
    event.event_type === "slack.thread_reply_received"
  )
    return null;
  if (event.companion != null) {
    route.companion = companionScope(event.companion, route);
    if (!route.companion) return null;
    route.sequence = event.companion.sequence;
    route.group = true;
  }
  if (
    channel === "whatsapp" &&
    record.is_blocked === true &&
    !(
      route.sponsored &&
      record.is_group === true &&
      route.companion?.activation
    )
  )
    return null;
  route.noControls =
    media.length > 0 ||
    route.group ||
    Boolean(route.companion) ||
    route.channel === "a2a" ||
    route.channel === "call" ||
    route.channel === "computer" ||
    (channel === "slack" && allowedSenders.length > 0);
  if (
    route.group &&
    route.channel !== "sms" &&
    options.groupReplyMode === "mention" &&
    !addressed &&
    (channel === "slack" ||
      (!record?.agent_mentioned &&
        !mentionsAgent(caption ?? "", identity.agentHandle)))
  )
    return null;
  // Identifies the source message; unlike the session key it never changes.
  route.source = route.companion
    ? digest(
        channel,
        connection,
        route.companion.conversation,
        route.companion.id,
        route.companion.activation,
      )
    : digest(channel, connection, conversation, subthread || null);
  route.conversationThread =
    route.companion || channel === "slack"
      ? route.source
      : digest(channel, connection, conversation, null);
  // A known person has one session across email and the phone channels.
  // Groups, Slack threads and agent tasks stay with their own conversation.
  route.person =
    !route.group &&
    !route.companion &&
    ["email", "sms", "imessage", "whatsapp", "call"].includes(channel) &&
    people.contact?.id
      ? people.contact.id
      : null;
  route.thread = route.person
    ? digest("contact", route.person)
    : route.conversationThread;
  return route;
}

const changed = (message) =>
  Object.assign(new Error(message), { permanent: true });

export function recipientsAllowed(route, recipients, own) {
  const policies = [route.allowedRecipients];
  if (route.group && !route.companion?.activation && route.channel !== "slack")
    policies.push(route.allowedSenders);
  const restricted = policies.filter((list) => list?.length);
  if (!restricted.length) return true;
  if (
    !Array.isArray(recipients) ||
    recipients.some((value) => typeof value !== "string" || !value.trim())
  )
    return false;
  const external = recipients
    .map(normalized)
    .filter((r) => !own.map(normalized).includes(r));
  return (
    external.length > 0 &&
    restricted.every((list) =>
      external.every((r) => list.some((value) => normalized(value) === r)),
    )
  );
}

async function slackSource(route, client, identity) {
  const { connections } = await client.slack.listConnections(identity.id);
  const active = connections.filter(
    (c) =>
      c.id === route.connection &&
      c.identityId === identity.id &&
      c.workspaceId === route.workspace &&
      c.status === "connected",
  );
  if (
    active.length !== 1 ||
    active[0].botUserId === route.actor ||
    (route.generation != null && active[0].generation !== route.generation)
  )
    return false;
  route.generation = active[0].generation;
  if (route.companion || route.allowedSenders.length) {
    const profile = await client.slack.getUser(route.connection, route.actor);
    if (profile?.id !== route.actor || !profile.team_id || profile.is_bot)
      return false;
    route.sender = profile.team_id + ":" + route.actor;
    if (
      !route.sponsored &&
      route.allowedSenders.length &&
      !route.allowedSenders.some(
        (a) => normalized(a) === normalized(route.sender),
      )
    )
      return false;
  }
  if (route.companion || (waitsForTranscript(route) && route.archivedMessage)) {
    const source = await archivedSlackSource(route, client);
    if (!source) return false;
    route.archivedMessage = source.id;
    refreshMedia(route, source.files);
  }
  return recipientsAllowed(
    route,
    ["slack:" + route.connection + ":" + route.conversation],
    [],
  );
}

async function taskSource(route, identity) {
  const task = await identity.a2aTask(route.conversation);
  if (
    task.id !== route.conversation ||
    task.contextId !== route.contextId ||
    (task.target != null && task.target.identityId !== identity.id) ||
    task.caller?.identityId !== route.callerId ||
    normalized(task.caller?.handle || task.caller?.identityId) !==
      normalized(route.sender) ||
    !["submitted", "working"].includes(task.state)
  )
    return false;
  const callerRoles = new Set(["caller", "role_caller", "user", "role_user"]);
  const latest = task.messages?.findLast((item) =>
    callerRoles.has(normalized(item.role)),
  );
  if (!latest || latest.messageId !== route.message) return false;
  route.text = latest.parts
    .map((part) => clean(part.text))
    .filter(Boolean)
    .join("\n");
  return Boolean(route.text);
}

async function smsSource(route, identity) {
  // The SMS notification names the authoritative phone and conversation, but
  // does not carry isGroup/participants. A null recipients array is normal
  // for inbound group MMS. Resolve the current membership for every turn.
  const conversation = await findTextConversation(route, identity);
  if (!conversation) return false;
  if (
    typeof conversation.isGroup !== "boolean" ||
    !Array.isArray(conversation.participants) ||
    !conversation.participants.length ||
    conversation.participants.some(
      (p) => typeof p !== "string" || !/^\+[1-9]\d{6,14}$/.test(p),
    ) ||
    !conversation.participants.includes(route.sender)
  )
    return false;
  const members = [...new Set(conversation.participants)].sort();
  if (
    members.length !== conversation.participants.length ||
    conversation.isGroup !== members.length > 1 ||
    (!conversation.isGroup &&
      conversation.remotePhoneNumber !== route.sender) ||
    (route.companion && !conversation.isGroup)
  )
    return false;
  // A send replay must not expand the audience that saw the original turn.
  if (
    route.smsMembers &&
    JSON.stringify(route.smsMembers) !== JSON.stringify(members)
  )
    return false;
  route.smsMembers = members;
  route.group = conversation.isGroup;
  route.noControls ||= route.group;
  return (
    (!route.group ||
      route.groupReplyMode !== "mention" ||
      mentionsAgent(route.caption ?? route.text, identity.agentHandle)) &&
    recipientsAllowed(route, members, [identity.phoneNumber.number])
  );
}

async function messagingSource(route, identity) {
  if (route.channel === "email") {
    const source = await identity.getMessage(route.message);
    if (
      source.id !== route.message ||
      source.direction !== "inbound" ||
      source.mailboxId !== identity.mailbox.id ||
      (source.threadId || source.id) !== route.conversation ||
      normalized(source.fromAddress) !== normalized(route.sender)
    )
      return false;
    route.text = [
      source.subject,
      source.bodyText ?? source.bodyHtml,
      describeMedia(attachments(source.attachmentMetadata)),
    ]
      .filter(Boolean)
      .join("\n");
    const recipients = source.replyAllRecipients;
    if (!Array.isArray(recipients?.to) || !Array.isArray(recipients?.cc))
      return false;
    const audience = [
      ...new Set([...recipients.to, ...recipients.cc].map(normalized)),
    ].sort();
    if (
      !audience.length ||
      (route.replyRecipients &&
        JSON.stringify(route.replyRecipients) !== JSON.stringify(audience))
    )
      return false;
    route.replyRecipients = audience;
    // A reply that reaches anyone besides the sender is not a private
    // conversation with them, whatever address the message asked to answer.
    route.group ||=
      !audience.includes(normalized(route.sender)) ||
      audience.filter(
        (address) => address !== normalized(identity.mailbox.emailAddress),
      ).length > 1;
    route.noControls ||= route.group;
    return (
      Boolean(route.text) &&
      recipientsAllowed(route, route.replyRecipients, [
        identity.mailbox.emailAddress,
      ])
    );
  }
  if (route.channel === "imessage" || route.channel === "whatsapp") {
    const whatsapp = route.channel === "whatsapp";
    const source = whatsapp
      ? await identity.getWhatsAppMessage(route.message)
      : await identity.getIMessage(route.message);
    if (
      source.id !== route.message ||
      source.conversationId !== route.conversation ||
      source.direction !== "inbound" ||
      (whatsapp && source.agentIdentityId !== identity.id) ||
      (source.isBlocked === true &&
        !(
          route.sponsored &&
          source.isGroup === true &&
          route.companion?.activation
        )) ||
      (source.senderNumber || source.remoteNumber) !== route.sender ||
      !samePhoneThread(route, source)
    )
      return false;
    refreshMedia(route, source.media);
    {
      // Both the model turn and its eventual delivery are bound to the same
      // current audience. An old webhook is not proof of present membership.
      const destination = whatsapp
        ? await identity.getWhatsAppConversation(route.conversation)
        : await identity.getIMessageConversation(route.conversation);
      // One WhatsApp conversation can span more than one line; the service
      // then names it by its first line and reports the line in use.
      if (
        (destination.id !== route.conversation &&
          !(
            whatsapp &&
            destination.activeConversationId === route.conversation &&
            destination.id === source.logicalConversationId
          )) ||
        typeof destination.isGroup !== "boolean" ||
        Boolean(source.isGroup || route.group) !== destination.isGroup ||
        (!destination.isGroup && destination.remoteNumber !== route.sender) ||
        (destination.isGroup &&
          (!Array.isArray(destination.participants) ||
            !destination.participants.includes(route.sender) ||
            destination.participants.some(
              (p) => !/^\+[1-9]\d{6,14}$/.test(p),
            ))) ||
        (whatsapp &&
          (destination.agentIdentityId !== identity.id ||
            destination.unresolvedParticipantCount > 0))
      )
        return false;
      const members = destination.isGroup
        ? [...new Set(destination.participants)].sort()
        : [destination.remoteNumber];
      if (
        route.members &&
        JSON.stringify(route.members) !== JSON.stringify(members)
      )
        return false;
      route.members = members;
      route.group = destination.isGroup;
      route.noControls ||= route.group;
      if (
        route.group &&
        route.groupReplyMode === "mention" &&
        !(whatsapp && source.agentMentioned) &&
        !mentionsAgent(route.caption ?? route.text, identity.agentHandle)
      )
        return false;
      if (
        !recipientsAllowed(route, members, [
          identity.whatsappNumber,
          identity.imessageNumber?.number,
        ])
      )
        return false;
    }
    return true;
  }
  if (route.channel === "sms") {
    if (!(await smsSource(route, identity))) return false;
    if (waitsForTranscript(route)) {
      const source = await identity.getText(route.message);
      if (
        source.id !== route.message ||
        source.direction !== "inbound" ||
        source.conversationId !== route.conversation ||
        source.localPhoneNumber !== identity.phoneNumber?.number ||
        (source.senderPhoneNumber || source.remotePhoneNumber) !== route.sender
      )
        return false;
      refreshMedia(route, source.media);
    }
    return true;
  }

  return true;
}

export async function beforeTurn(
  route,
  client,
  identity,
  { hasSession = false } = {},
) {
  if (route.channel === "a2a") return taskSource(route, identity);
  if (route.channel === "call" || route.channel === "computer") return true;
  if (route.channel === "slack") {
    if (!(await slackSource(route, client, identity))) return false;
  } else if (!(await messagingSource(route, identity))) return false;
  if (route.media?.length) {
    route.text = [route.caption, describeMedia(route.media)]
      .filter(Boolean)
      .join("\n");
  }
  return prepareCompanion(route, client, identity, hasSession);
}

export async function sendReply(route, text, idempotencyKey, client, identity) {
  // A call follow-up starts on the line the call used, not from a message.
  if (route.followUp) {
    if (
      !recipientsAllowed(
        route,
        [route.sender],
        [identity.phoneNumber?.number, identity.imessageNumber?.number],
      )
    )
      throw changed("Message destination changed.");
    return route.channel === "sms"
      ? identity.sendText({ to: route.sender, text, idempotencyKey })
      : identity.sendIMessage({
          conversationId: route.conversation,
          text,
          idempotencyKey,
        });
  }
  if (!(await companionStillActive(route, client, identity)))
    throw changed("Companion reply scope has changed.");
  if (
    route.channel !== "a2a" &&
    route.channel !== "slack" &&
    !(await messagingSource(route, identity))
  )
    throw changed("Message destination changed.");
  switch (route.channel) {
    case "email": {
      const parent = route.companionReply?.replyToMessageId ?? route.message;
      if (route.companionReply) {
        const source = await identity.getMessage(parent);
        const audience = source.replyAllRecipients;
        const equal = (a, b) =>
          Array.isArray(a) &&
          Array.isArray(b) &&
          JSON.stringify(a.map(normalized).sort()) ===
            JSON.stringify(b.map(normalized).sort());
        if (
          source.id !== parent ||
          source.threadId !== route.conversation ||
          source.mailboxId !== identity.mailbox.id ||
          !equal(audience?.to, route.companionReply.to ?? []) ||
          !equal(audience?.cc, route.companionReply.cc ?? []) ||
          !recipientsAllowed(
            route,
            [...audience.to, ...audience.cc],
            [identity.mailbox.emailAddress],
          )
        )
          throw changed("Email recipients changed.");
      }
      return identity.replyAllEmail(parent, { bodyText: text, idempotencyKey });
    }
    case "sms":
      return identity.sendText({
        conversationId: route.conversation,
        text,
        idempotencyKey,
      });
    case "imessage":
      return identity.sendIMessage({
        conversationId: route.conversation,
        ...(route.subthread ? { replyToMessageId: route.message } : {}),
        text,
        idempotencyKey,
      });
    case "whatsapp":
      return identity.sendWhatsApp({
        conversationId: route.conversation,
        text,
        idempotencyKey,
      });
    case "slack": {
      if (!(await slackSource(route, client, identity)))
        throw changed("Slack destination changed.");
      const threadTs = route.subthread || null;
      const action = await client.slack.sendMessage(route.connection, {
        conversationId: route.conversation,
        threadTs,
        text,
        idempotencyKey,
      });
      if (action.status !== "sent")
        throw new Error("Slack send not confirmed.");
      return action;
    }
    case "a2a": {
      let current;
      try {
        current = await taskSource(route, identity);
      } catch (error) {
        // Reading the task changes nothing, so this delivery can be retried.
        throw Object.assign(error, { beforeSend: true });
      }
      if (!current) return { skipped: true };
      const outcome = parseA2AOutcome(text);
      if (route.guardFailure) {
        // Older SDKs silently discard the server-side precondition.
        if (typeof identity.refreshHostedConversation !== "function" || outcome.intent !== "fail")
          return { skipped: true };
        outcome.expectedCallerMessageId = route.message;
      }
      return identity.a2aReply(route.conversation, outcome);
    }
    default:
      throw new Error("Unknown reply channel.");
  }
}

export async function subscribe(
  client,
  identity,
  url,
  { slackEnabled = false } = {},
) {
  const owners = [];
  if (identity.mailbox)
    owners.push([
      { mailboxId: identity.mailbox.id },
      ["message.received", "message.failed", "message.bounced"],
    ]);
  if (identity.phoneNumber)
    owners.push([
      { phoneNumberId: identity.phoneNumber.id },
      ["text.received", "text.delivery_failed", "text.delivery_unconfirmed"],
    ]);
  const identityEvents = [
    "message.transcription_finished",
    "call.ended",
    ...taskEvents,
  ];
  if (slackEnabled) identityEvents.push(...slackEvents);
  if (identity.imessageEnabled)
    identityEvents.push("imessage.received", "imessage.delivery_failed");
  if (identity.whatsappEnabled || identity.whatsappNumber)
    identityEvents.push(
      "whatsapp.received",
      "whatsapp.delivery_failed",
      "whatsapp.delivery_unconfirmed",
    );
  owners.push([{ agentIdentityId: identity.id }, identityEvents]);
  const subscriptions = client.webhooks.subscriptions;
  for (const [owner, eventTypes] of owners) {
    const scope = owner.agentIdentityId ? { scope: "identity" } : {};
    const list = await subscriptions.list({ ...owner, ...scope, url });
    const same = list.filter((sub) => sub.url === url);
    if (
      same.some(
        (sub) =>
          sub.status !== "active" &&
          sub.eventTypes.some((t) => eventTypes.includes(t)),
      )
    ) {
      throw problem(
        "An existing gateway subscription is paused; resume it before starting.",
      );
    }
    const covered = new Set(same.flatMap((sub) => sub.eventTypes));
    const missing = eventTypes.filter((type) => !covered.has(type));
    if (!missing.length) continue;
    if (same.length && !owner.agentIdentityId) {
      const row = same[0];
      await subscriptions.update(row.id, {
        eventTypes: [...new Set([...row.eventTypes, ...missing])],
      });
    } else {
      await subscriptions.create({ ...owner, url, eventTypes: missing });
    }
  }
}
