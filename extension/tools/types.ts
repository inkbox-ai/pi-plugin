import type { ZodType } from "zod";
import type { InkboxRuntime } from "../client.ts";
import type { EmailSource } from "../schedule-requester.ts";
import type { VaultRuntime } from "../vault.ts";

export interface ToolContext {
  callId: string;
  sessionID: string;
  abort?: AbortSignal;
  directory: string;
  /** `patterns` names what an "always allow" answer would cover. */
  confirm(
    title: string,
    message: string,
    patterns?: string[],
  ): Promise<boolean>;
}
export interface ToolDeps {
  runtime: InkboxRuntime;
  scheduleEmail?: EmailSource & { signal: AbortSignal };
  vault: VaultRuntime;
  config: {
    home: string;
    slackEnabled: boolean;
    /** Remote operations removed from the catalog and refused. */
    remoteToolsExclude?: string[];
    outbound: {
      approval: "auto" | "ask" | "allowlist";
      allowedRecipients: string[];
    };
  };
}
export interface RegisteredTool {
  name: string;
  group: string;
  defaultEnabled: boolean;
  sensitive?: boolean;
  definition: {
    description: string;
    args: Record<string, ZodType>;
    execute(
      args: any,
      ctx: ToolContext,
    ): Promise<
      | string
      | { title?: string; output: string; details?: Record<string, unknown> }
    >;
  };
}
