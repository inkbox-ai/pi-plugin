import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerInkbox } from "../extension/index.ts";
import type { EmailSource } from "../extension/schedule-requester.ts";
import { isToolEnabled } from "../extension/selection.js";
import { reminderGuidance } from "./prompts.js";
import { BACKGROUND_TITLE, PERMISSION_TITLE, permissionRequest } from "./pi-rpc.js";

type Ui = {
  input(
    title: string,
    placeholder?: string,
    options?: { signal?: AbortSignal },
  ): Promise<string | undefined>;
};

function describeCall(name: string, input: Record<string, unknown>): string {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  if (name === "bash") return "run the command: " + text(input.command);
  if (name === "write")
    return "create or overwrite the file " + text(input.path);
  if (name === "edit") return "edit the file " + text(input.path);
  return "use " + name + " with " + JSON.stringify(input);
}

const SAVED = Symbol.for("inkbox.pi.turn");
const saved = globalThis as { [SAVED]?: string };

// Loaded only into a Pi process the gateway starts, for one incoming event or
// for chat. Pi loads it again for each session a chat process switches to.
export default function gatewayTurn(pi: ExtensionAPI) {
  const raw = process.env.INKBOX_PI_TURN ?? saved[SAVED];
  // Without the turn description nothing would gate Pi's own tools.
  if (!raw)
    throw new Error("This extension is loaded only by the Inkbox gateway.");
  // Keep the turn description out of the environment of commands the agent runs.
  delete process.env.INKBOX_PI_TURN;

  const turn = JSON.parse(raw) as {
    context: string;
    modelKey?: string;
    refreshBackground?: boolean;
    scheduleEmail?: EmailSource;
    attended: boolean;
    autoAllowedTools: string[];
    profile: Parameters<typeof registerInkbox>[1] | null;
  };
  const { refreshBackground, scheduleEmail, ...reusable } = turn;
  saved[SAVED] = JSON.stringify(reusable);
  // This process serves one scoped turn. Pi reloads the extension after
  // switching sessions, so repeat the in-memory override on each load.
  if (turn.modelKey) pi.registerProvider("inkbox", { apiKey: turn.modelKey });
  // Pi passes a request-local copy here. Neither the session nor compaction
  // sees the extra entry. The gateway uses a new process for each delivery.
  if (refreshBackground) {
    pi.on("context", async (event, ctx) => {
      // Keep resumed exchanges in place and present any gaps beside this input.
      const live = event.messages.findLastIndex((message) => message.role === "user");
      if (live < 0) return;
      const background = await ctx.ui.input(BACKGROUND_TITLE, undefined, { signal: ctx.signal });
      if (!background || ctx.signal?.aborted) return;
      const messages = event.messages.slice();
      messages.splice(live, 0, {
        role: "custom", customType: "inkbox.background", content: background,
        display: false, timestamp: Date.now(),
      });
      return { messages };
    });
  }
  const ask = async (
    ui: Ui,
    key: string,
    summary: string,
    signal?: AbortSignal,
  ) =>
    (await ui.input(PERMISSION_TITLE, permissionRequest(key, summary), {
      signal,
    })) === "allow";

  if (turn.profile) {
    const lifetime = new AbortController();
    if (scheduleEmail) {
      // Pi may end a run and continue the same delivery after a provider
      // retry or compaction. Match the gateway's RPC completion boundary.
      pi.on("agent_settled", () => lifetime.abort());
      pi.on("session_shutdown", () => lifetime.abort());
    }
    registerInkbox(pi, turn.profile, {
      scheduleEmail: scheduleEmail && { ...scheduleEmail, signal: lifetime.signal },
      // Reading a file to send it is file access, which needs someone to ask.
      localFiles: turn.attended,
      confirm: (ctx, request, signal) =>
        ask(
          ctx.ui,
          [request.title, ...[...(request.patterns ?? [])].sort()].join(" "),
          "use " + request.title + ": " + request.message,
          signal,
        ),
    });
    const automatic = new Set(turn.autoAllowedTools);
    pi.on("tool_call", async (event, ctx) => {
      if (
        event.toolName.startsWith("inkbox_") ||
        automatic.has("*") ||
        automatic.has(event.toolName)
      )
        return;
      if (
        await ask(
          ctx.ui,
          event.toolName,
          describeCall(event.toolName, event.input as Record<string, unknown>),
          ctx.signal,
        )
      )
        return;
      return {
        block: true,
        reason:
          "The person in this conversation did not approve this action. Do not retry it unless they ask.",
      };
    });
  }
  // Append to Pi's resolved prompt so its own instructions and persona stay intact.
  pi.on("before_agent_start", (event, ctx) => {
    const model = ctx.model;
    const selected =
      model?.provider && model.id
        ? "\nCurrent model: " + model.provider + "/" + model.id
        : "";
    let reminders = "";
    if (turn.profile) {
      // A schedule write has no recipients to check against an allowlist.
      // The identity's live catalog still decides whether the operation exists.
      const { tools, outbound, remoteToolsExclude } = turn.profile;
      const active = pi.getActiveTools();
      const canLookupSchedule =
        (turn.attended ||
          turn.profile.autoApproveInkboxTools ||
          outbound?.approval === "auto") &&
        active.includes("inkbox_remote_tools") &&
        active.includes("inkbox_remote_call") &&
        !remoteToolsExclude?.includes("inkbox_schedule_create") &&
        !outbound?.allowedRecipients?.length &&
        outbound?.approval !== "allowlist" &&
        isToolEnabled(
          { name: "inkbox_schedule_create", group: "remote", defaultEnabled: true },
          new Set(tools?.enable),
          new Set(tools?.disable),
        );
      // A Chat process can serve many turns. Refresh the time for each one.
      reminders = "\n\n" + reminderGuidance(canLookupSchedule, !!scheduleEmail);
    }
    return {
      systemPrompt: event.systemPrompt + "\n\n" + turn.context + selected + reminders,
    };
  });
}
