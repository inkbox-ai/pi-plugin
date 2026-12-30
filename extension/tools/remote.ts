import { createHash } from "node:crypto";
import { join } from "node:path";
import { RemoteMcp, type RemoteToolResult } from "@inkbox/sdk/remote-mcp";
import { z } from "zod";
import { directReplyReceipt, messageKey } from "../email-receipt.js";
import { approveOutbound } from "../permissions.ts";
import { scheduleRequester, scheduleResult } from "../schedule-requester.ts";
import { isToolEnabled } from "../selection.js";
import type { RegisteredTool, ToolContext, ToolDeps } from "./types.ts";

// A remote operation with a local tool follows that tool's enable setting, so
// turning a local tool off also closes its remote route.
const equivalents = new Map(
  Object.entries({
    inkbox_contacts_list: "inkbox_list_contacts",
    inkbox_contact_get: "inkbox_get_contact",
    inkbox_contact_create: "inkbox_create_contact",
    inkbox_contact_update: "inkbox_update_contact",
    inkbox_contact_delete: "inkbox_delete_contact",
    inkbox_notes_list: "inkbox_list_notes",
    inkbox_note_get: "inkbox_get_note",
    inkbox_note_create: "inkbox_create_note",
    inkbox_note_update: "inkbox_update_note",
    inkbox_note_delete: "inkbox_delete_note",
    inkbox_email_get: "inkbox_get_email",
    inkbox_emails_list: "inkbox_list_emails",
    inkbox_email_send: "inkbox_send_email",
    inkbox_email_reply: "inkbox_send_email",
    inkbox_email_forward: "inkbox_forward_email",
    inkbox_text_send: "inkbox_send_sms",
    inkbox_imessage_send: "inkbox_send_imessage",
    inkbox_imessage_react: "inkbox_send_imessage_reaction",
    inkbox_imessage_unreact: "inkbox_send_imessage_reaction",
    inkbox_whatsapp_send: "inkbox_send_whatsapp",
    inkbox_whatsapp_react: "inkbox_send_whatsapp",
    inkbox_whatsapp_unreact: "inkbox_send_whatsapp",
    inkbox_slack_send: "inkbox_slack_send_message",
    inkbox_slack_messages_search: "inkbox_slack_search",
    inkbox_slack_connections_list: "inkbox_slack_list_connections",
    inkbox_slack_channels_list: "inkbox_slack_list_conversations",
    inkbox_call_place: "inkbox_place_call",
    inkbox_calls_list: "inkbox_list_calls",
    inkbox_call_get: "inkbox_list_calls",
    inkbox_a2a_task_send: "inkbox_a2a_call",
    inkbox_a2a_task_reply: "inkbox_a2a_reply",
    inkbox_a2a_task_get: "inkbox_a2a_check",
    inkbox_a2a_tasks_list: "inkbox_list_a2a_tasks",
    inkbox_email_flags_update: "inkbox_mark_emails_read",
    inkbox_conversation_mark_read: "inkbox_mark_text_conversation_read",
  }),
);

// Any other operation follows the local group its name belongs to, or the
// remote group when it belongs to none.
const groups: [prefix: string, group: string][] = [
  ["inkbox_a2a_", "a2a"],
  ["inkbox_call_", "calls"],
  ["inkbox_calls_", "calls"],
  ["inkbox_contact_rule", "contact-rules"],
  ["inkbox_contact", "contacts"],
  ["inkbox_email", "email"],
  ["inkbox_thread_", "email"],
  ["inkbox_imessage_", "imessage"],
  ["inkbox_note_access", "access"],
  ["inkbox_note", "notes"],
  ["inkbox_text", "sms"],
  ["inkbox_sms_", "sms"],
  ["inkbox_slack_", "slack"],
  ["inkbox_whatsapp_", "whatsapp"],
  ["inkbox_vault_", "vault"],
  ["inkbox_credential", "vault"],
  ["inkbox_totp", "vault"],
];
const offByDefault = new Set(["access", "vault"]);

function remoteGroup(name: string): string {
  return groups.find(([prefix]) => name.startsWith(prefix))?.[1] ?? "remote";
}

function emailRejected(result: RemoteToolResult): boolean {
  const meta = result._meta as { "inkbox/error"?: { code?: string } } | undefined;
  const code = meta?.["inkbox/error"]?.code;
  if (code === "forwarded_api_409") {
    // Other conflicts can mean a send is still in progress.
    const first = result.content[0] as { text?: string } | undefined;
    return typeof first?.text === "string" && first.text.startsWith(
      "Forwarded API request conflicted with current state (upstream_status=409): Reply recipients do not match the selected message."
    );
  }
  return !!code && ["invalid_arguments", "temporarily_unavailable", "mailbox_not_assigned", "mailbox_inactive",
    "forwarded_api_400", "forwarded_api_401", "forwarded_api_403", "forwarded_api_404",
    "forwarded_api_422", "forwarded_api_429"].includes(code);
}

const addresses = (value: unknown) =>
  value && typeof value === "object"
    ? Object.values(value).flatMap((list) => (Array.isArray(list) ? list : []))
    : [];

// Who a send reaches, for the outbound allowlist. Any other write has no
// recipients to check, so a configured allowlist refuses it.
function recipients(name: string, args: Record<string, unknown>): unknown[] {
  if (name === "inkbox_email_send" || name === "inkbox_email_forward")
    return addresses(args.recipients);
  if (name === "inkbox_email_reply") return addresses(args.approved_recipients);
  if (name === "inkbox_text_send") return Array.isArray(args.to) ? args.to : [];
  if (name === "inkbox_imessage_send" || name === "inkbox_whatsapp_send")
    // A conversation send reaches the conversation's members, not `recipient`.
    return args.conversation_id != null
      ? []
      : [args.recipient].flat().filter((value) => value != null);
  return [];
}

// Operations that read several channels, with the channels a request that
// names none covers. Each channel follows its own group.
const channels = ["email", "sms", "imessage", "whatsapp", "slack", "calls"];
const messaging = ["email", "sms", "imessage", "whatsapp", "slack"];
const crossChannel = new Map([
  ["inkbox_conversations_list", messaging],
  ["inkbox_conversation_get", messaging],
  [
    "inkbox_contact_correspondence_list",
    ["email", "sms", "imessage", "calls", "slack"],
  ],
]);

// The channels a cross-channel request names, or undefined when it names none.
function requestedChannels(name: string, args: Record<string, unknown>) {
  const named =
    name === "inkbox_contact_correspondence_list" ? args.channels : args.channel;
  if (named === undefined || named === null) return undefined;
  return Array.isArray(named) ? named : [named];
}

export function remoteTools(
  deps: ToolDeps,
  localTools: RegisteredTool[],
  selection: { enable: string[]; disable: string[] },
): RegisteredTool[] {
  const pendingReplies = new Set<string>();
  const enable = new Set(selection.enable);
  const disable = new Set(selection.disable);
  const excluded = new Set(deps.config.remoteToolsExclude ?? []);
  const prepare = deps.scheduleEmail && scheduleRequester(deps.scheduleEmail);
  const active = new Set(
    localTools
      .filter((tool) => isToolEnabled(tool, enable, disable))
      .map((tool) => tool.name),
  );
  function channelOpen(channel: unknown) {
    if (typeof channel !== "string" || !channels.includes(channel)) return false;
    if (channel === "slack" && !deps.config.slackEnabled) return false;
    return isToolEnabled(
      { name: channel, group: channel, defaultEnabled: true } as RegisteredTool,
      enable,
      disable,
    );
  }
  function allowed(name: string) {
    if (excluded.has(name) || disable.has(name)) return false;
    if (crossChannel.get(name)?.some(channelOpen) === false) return false;
    const local = equivalents.get(name);
    if (local !== undefined) return active.has(local);
    const group = remoteGroup(name);
    if (group === "slack" && !deps.config.slackEnabled) return false;
    return isToolEnabled(
      {
        name,
        group,
        defaultEnabled: !offByDefault.has(group),
      } as RegisteredTool,
      enable,
      disable,
    );
  }
  async function catalog(ctx: ToolContext) {
    ctx.abort?.throwIfAborted();
    const client = await deps.runtime.getClient();
    const account = await client.whoami();
    if (account.authSubtype !== "api_key.agent_scoped.claimed") {
      throw new Error("Remote tools require a claimed agent identity.");
    }
    const identity = await deps.runtime.getIdentity();
    const sessionHash = createHash("sha256")
      .update(ctx.sessionID)
      .digest("hex");
    const remote = new RemoteMcp({
      apiKey: client._apiKey,
      baseUrl: client._baseUrl,
      identity: identity.id,
      journalPath: join(deps.config.home, "remote-calls", sessionHash),
    });
    const tools = (await remote.refresh({ signal: ctx.abort })).filter((tool) =>
      allowed(tool.name),
    );
    return { identity, remote, tools };
  }
  return [
    {
      name: "inkbox_remote_tools",
      group: "remote",
      defaultEnabled: true,
      definition: {
        description:
          "Discover enabled remote Inkbox operations with their exact JSON input schemas.",
        args: { name: z.string().optional() },
        async execute({ name }, ctx) {
          const { tools } = await catalog(ctx);
          return JSON.stringify(
            name ? tools.filter((tool) => tool.name === name) : tools,
          );
        },
      },
    },
    {
      name: "inkbox_remote_call",
      group: "remote",
      defaultEnabled: true,
      definition: {
        description:
          "Execute an enabled operation from inkbox_remote_tools using the discovered schema. Use channel-specific tools for sending.",
        args: {
          name: z.string(),
          arguments: z.record(z.string(), z.unknown()),
        },
        async execute({ name, arguments: args }, ctx) {
          if (!allowed(name)) throw new Error("This operation is not enabled.");
          const covered = crossChannel.get(name);
          if (covered) {
            const named = requestedChannels(name, args);
            if (!named && !covered.every(channelOpen))
              throw new Error(
                "Some channels are not enabled. Name only enabled channels.",
              );
            if (named && (!named.length || !named.every(channelOpen)))
              throw new Error("This channel is not enabled.");
          }
          if (!ctx.callId || !ctx.sessionID)
            throw new Error("Missing native tool-call identity.");
          const { identity, tools, remote } = await catalog(ctx);
          const descriptor = tools.find((tool) => tool.name === name);
          if (!descriptor)
            throw new Error("Remote operation no longer available.");
          const schedule = name === "inkbox_schedule_create" ? prepare : undefined;
          let missing = false;
          const validate = () => {
            ctx.abort?.throwIfAborted();
            if (schedule) deps.scheduleEmail?.signal.throwIfAborted();
          };
          if (schedule) {
            validate();
            ({ args, missing } = await schedule(args, identity, tools));
            validate();
          }
          if (descriptor.annotations?.readOnlyHint !== true) {
            const reached = recipients(name, args);
            if (reached.some((value) => typeof value !== "string"))
              throw new Error("Recipients must be strings.");
            await approveOutbound(ctx, deps.config, {
              // A send is approved per operation and recipient, like a channel tool.
              tool: reached.length ? name : "inkbox_remote_call",
              recipients: reached as string[],
              patterns: [name],
              summary:
                "Run remote operation " +
                name +
                " with arguments: " +
                JSON.stringify(args),
            });
          }
          validate();
          let submitted = false;
          const key = name === "inkbox_email_reply" && typeof args.message_id === "string"
            ? JSON.stringify([ctx.sessionID, messageKey(args.message_id)]) : undefined;
          const uncertain = "Email reply delivery is uncertain. Do not send a second reply.";
          const beforeSubmit = () => {
            if (!key) return;
            if (pendingReplies.has(key)) throw new Error(uncertain);
            pendingReplies.add(key);
            submitted = true;
          };
          try {
            const result = await remote.call(name, args, {
              callIdentity: ctx.callId,
              signal: ctx.abort,
              beforeExecute: validate,
              ...(key ? { beforeSubmit } : {}),
            });
            const output = JSON.stringify(schedule ? scheduleResult(result, missing) : result);
            if (!key || (!submitted && result.isError)) return output;
            const receipt = directReplyReceipt(args.message_id, result);
            if (result.isError && emailRejected(result)) {
              pendingReplies.delete(key);
              if (args.reply_all === true) return output;
              return { output, details: { directReply: { ...receipt, rejected: true } } };
            }
            if (receipt?.id) pendingReplies.delete(key);
            return { output: receipt?.id ? output : uncertain, details: { directReply: receipt } };
          } catch (error) {
            if (!submitted) throw error;
            return {
              output: uncertain,
              details: { directReply: directReplyReceipt(args.message_id, undefined) },
            };
          }
        },
      },
    },
  ];
}
