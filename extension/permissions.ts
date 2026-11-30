import type { ToolContext, ToolDeps } from "./tools/types.ts";

export async function approveOutbound(
  ctx: ToolContext,
  config: ToolDeps["config"],
  request: {
    tool: string;
    recipients: string[];
    patterns?: string[];
    summary: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  ctx.abort?.throwIfAborted();
  const { approval, allowedRecipients } = config.outbound;
  // Email addresses and phone numbers are matched like the channel tools.
  // URLs and Slack selectors have case-sensitive paths or resource IDs.
  const normalize = (value: string) => {
    const trimmed = value.trim();
    return /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : trimmed.toLowerCase();
  };
  const allowed = new Set(allowedRecipients.map(normalize));
  if (approval === "allowlist" && !allowed.size)
    throw new Error("Outbound allowlist is empty.");
  if (
    allowed.size &&
    (!request.recipients.length ||
      request.recipients.some((v) => !allowed.has(normalize(v))))
  )
    throw new Error(
      "One or more recipients are unknown or not on the outbound allowlist.",
    );
  if (approval === "allowlist" || approval === "auto") return;
  const targets = request.recipients.length
    ? request.recipients
    : request.patterns;
  // Who is reached comes first and is never shortened. Text the agent chose,
  // such as a subject, is kept to one bounded line so it cannot push the
  // recipients out of what the person is shown.
  const brief = (text: string, limit: number) => {
    const line = text.replace(/\s+/g, " ").trim();
    return line.length > limit
      ? line.slice(0, limit) + "… [" + (line.length - limit) + " more characters]"
      : line;
  };
  if (
    !targets?.length ||
    !(await ctx.confirm(
      request.tool,
      [
        (request.recipients.length ? "To " : "For ") + targets.join(", "),
        brief(request.summary, 300),
        ...(request.metadata ? [brief(JSON.stringify(request.metadata), 400)] : []),
      ].join("\n"),
      targets,
    ))
  )
    throw new Error("Outbound action was not approved.");
  ctx.abort?.throwIfAborted();
}
