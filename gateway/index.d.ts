import type { AgentIdentity, Inkbox } from "@inkbox/sdk";
import type { RequestListener } from "node:http";

export interface GatewayConfig {
  /** Private, persistent directory. Only one runtime may own an identity here. */
  home: string;
  baseUrl: string;
  projectDirectory: string;
  piBin?: string;
  /** Select this managed model even when resuming an event session. */
  managedModel?: string;
  slackEnabled?: boolean;
  groupReplyMode?: "auto" | "mention";
  companionResponseMode?: "safe" | "relaxed";
  allowedSenders?: string[];
  tools?: { enable?: string[]; disable?: string[] };
  outbound?: { approval?: "ask" | "allowlist" | "auto"; allowedRecipients?: string[] };
  /** Account key the turn's Inkbox tools act with. */
  apiKey?: string;
  /** Run Inkbox tools without the per-call question. Pi's own tools still ask. Default: false. */
  autoApproveInkboxTools?: boolean;
  /** Run every tool in every turn, external events included, without asking anyone. Default: false. */
  yolo?: boolean;
  /** Remote Inkbox operations removed from the catalog. Default: INKBOX_REMOTE_TOOLS_EXCLUDE. */
  remoteToolsExclude?: string[];
  /** Pi tools that run without asking the conversation. Default: read, grep, find, ls. */
  autoAllowedTools?: string[];
  /** How long an approval question waits for an answer. Default: 600. */
  permissionTimeoutS?: number;
  /** Include the sender's Inkbox contact memories in the turn. Default: true. */
  contactMemories?: boolean;
}

export interface ListenerConfig extends GatewayConfig {
  identity: string;
  apiKey: string;
  signingKey: string;
  publicUrl?: string;
  port?: number;
  tunnelName?: string;
  /** Listen on loopback at `port` only: no tunnel, public URL or subscriptions. */
  localDelivery?: boolean;
  /** Leave webhook subscriptions to whoever delivers the events. */
  subscriptionsManagedExternally?: boolean;
  /**
   * Hand each verified event to the delivery owner instead of queuing it here.
   * Its answer goes to the sender: false is a 500, an admission its status and body.
   */
  admitVerified?(event: AdmissionEvent): Promise<boolean | WebhookAdmission>;
  logger?: Pick<Console, "error">;
}

export interface AdmissionEvent {
  provider: "inkbox";
  verified: true;
  eventType: string;
  requestId: string;
  body: VerifiedEvent;
  headers: Record<string, string | string[] | undefined>;
}

export interface WebhookAdmission {
  status: 200 | 202;
  body: Record<string, unknown>;
}

export type ModelFailureCode =
  | "model_quota_exceeded"
  | "model_auth_failed"
  | "model_unavailable";

/** A delivery's outcome. Classified failures carry their code. */
export type DeliveryOutcome =
  | "absent" | "pending" | "completed" | "failed" | "uncertain"
  | { state: "failed"; code: ModelFailureCode | "native_dispatch_failed" };

export interface VerifiedEvent {
  id: string;
  event_type: string;
  data: unknown;
  companion?: unknown;
  hosted_delivery?: Record<string, unknown>;
}

export type EventState =
  | "unknown" | "queued" | "running" | "reply" | "report" | "sending"
  | "done" | "ignored" | "failed" | "uncertain" | "canceled";

export interface GatewayRuntime {
  /** The owning adapter must verify the event before admission. */
  acceptVerified(event: VerifiedEvent): "accepted" | "duplicate" | "ignored";
  eventState(eventId: string): EventState;
  lastFailure(eventId: string): { category: string; attempt: number } | null;
  eventResult(eventId: string): string | null;
  /** Admits an event once and returns its outcome; a repeat returns the current one. */
  dispatch(event: VerifiedEvent): DeliveryOutcome;
  dispatchConversation?(event: VerifiedEvent): Promise<DeliveryOutcome>;
  outcome(eventId: string): DeliveryOutcome;
  quarantine(eventId: string): void;
  activity(): { pending: number; uncertain: number };
  failed: Promise<never>;
  close(): Promise<void>;
}

export function createGatewayRuntime(
  config: GatewayConfig,
  dependencies: { client: Inkbox; identity: AgentIdentity; logger?: Pick<Console, "error"> },
): GatewayRuntime;

export function webhookHandler(
  signingKey: string,
  acceptVerified: (event: VerifiedEvent) => unknown,
  admitVerified?: ListenerConfig["admitVerified"],
): RequestListener;

export interface Gateway {
  /** Empty with local delivery. */
  publicUrl: string;
  identity: AgentIdentity;
  failed: Promise<void>;
  close(): Promise<void>;
  ready(): boolean;
  /** Runs an event the delivery owner admitted; `id` is its event ID. */
  dispatchVerified(id: string, event: AdmissionEvent): Promise<DeliveryOutcome>;
  eventState(id: string): DeliveryOutcome;
  /** Settles a delivery whose outcome is unknown; refused while it has work. */
  quarantineDelivery(id: string): void;
  activity(): { pending: number; uncertain: number };
}

export function startGateway(config: ListenerConfig): Promise<Gateway>;

export function loadConfig(env?: NodeJS.ProcessEnv): ListenerConfig;

/** Pi provider ID of the managed models. */
export const MANAGED_PROVIDER: "inkbox";

interface ManagedRoute {
  id: string;
  provider: "openai" | "anthropic" | "deepseek" | "openrouter";
  protocol: "responses" | "messages" | "chat_completions";
  context_window: number;
  max_output_tokens: number;
}

/**
 * Adds a custom Pi provider for a model gateway to `models.json` and selects
 * `model` as Pi's default. `baseUrl` is the gateway's OpenAI-style base, ending in `/v1`.
 */
export function writeManagedModels(options: {
  /** Default: PI_CODING_AGENT_DIR, else ~/.pi/agent. */
  agentDir?: string;
  provider: ManagedRoute["provider"];
  baseUrl: string;
  models: string[];
  /** Default: the first of `models`. */
  model?: string;
} & (
  | { apiKey: string; routes?: never }
  /** With catalog routes the proxy key is supplied by the launch environment. */
  | { routes: ManagedRoute[]; apiKey?: never }
)): { provider: "inkbox"; model: string };

export interface ChatSpec {
  run_id: string;
  session_id: string;
  prompt: string;
  model: string;
  model_key?: string;
  options?: { tool_policy?: "ask" | "yolo" };
}

export interface ChatEvent {
  seq: number;
  type: "message.delta" | "message.completed" | "tool.started" | "tool.completed";
  data: Record<string, unknown>;
}

export interface ChatHost {
  /** Queues a run; repeating the same spec is a no-op. */
  start(spec: ChatSpec): void;
  poll(runId: string, after?: number): {
    events: ChatEvent[];
    last_seq: number;
    done: boolean;
    failed: boolean;
    cancelled: boolean;
    requests: { id: string; payload: Record<string, unknown> }[];
  };
  respond(runId: string, requestId: string, response: { decision: "approve_once" | "deny" }): void;
  cancel(runId: string): Promise<void>;
  /** Forgets a settled run. */
  release(runId: string): void;
  activity(): { browser: number };
  close(): Promise<void>;
}

/** Chat turns run serially. Scoped credentials use a separate RPC process per turn. */
export function createChatHost(
  config: GatewayConfig & {
    /** Models a run may select, all from `provider`. */
    models: string[];
    scoped?: boolean;
    /** Default: MANAGED_PROVIDER. */
    provider?: string;
    /** Appended to Pi's system prompt for every chat turn. */
    instructions?: string;
    identity?: string;
    signingKey?: string;
  },
): ChatHost;

export interface HostedReport {
  mode: "hosted";
  context: string;
  ready: boolean;
  checks: { name: string; ok: boolean; detail: string }[];
}

/** Null unless INKBOX_HOSTED_MODE is 1. */
export function hostedDiagnostics(
  identity: string | undefined,
  harness: string,
  signingKey: string | undefined,
  env?: NodeJS.ProcessEnv,
): HostedReport | null;
