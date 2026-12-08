// Resolve the published package subpath just as a TypeScript adapter would.
import type { AgentIdentity, Inkbox, TextWebhookPayload } from "@inkbox/sdk";
import {
  createChatHost,
  createGatewayRuntime,
  loadConfig,
  startGateway,
  writeManagedModels,
  type DeliveryOutcome,
  type EventState,
  type GatewayConfig,
} from "@inkbox/pi-plugin/runtime";

// What an embedding application can set for the tools and approvals of a turn.
export const turnOptions = {
  apiKey: "key",
  autoAllowedTools: ["read", "grep"],
  permissionTimeoutS: 120,
  contactMemories: false,
  outbound: { approval: "ask", allowedRecipients: ["owner@example.com"] },
} satisfies Partial<GatewayConfig>;

export const started: EventState = "running";

export function adapter(config: GatewayConfig, client: Inkbox, identity: AgentIdentity) {
  const runtime = createGatewayRuntime({ ...config, ...turnOptions }, { client, identity });
  return {
    accept(event: TextWebhookPayload): EventState {
      runtime.acceptVerified(event);
      return runtime.eventState(event.id);
    },
    stop: () => runtime.close(),
  };
}

// A hosting platform that owns delivery, subscriptions and the model gateway.
export async function hosted(admit: (body: unknown) => Promise<boolean>) {
  const { model } = writeManagedModels({
    provider: "anthropic",
    baseUrl: "http://127.0.0.1:8080/v1",
    apiKey: "local",
    models: ["model-a", "model-b"],
  });
  const config = loadConfig();
  const chat = createChatHost({ ...config, models: ["model-a", "model-b"], instructions: "Be brief." });
  const gateway = await startGateway({
    ...config,
    localDelivery: true,
    subscriptionsManagedExternally: true,
    admitVerified: (event) => admit(event.body),
  });
  chat.start({ run_id: "r", session_id: "s", prompt: "hi", model, options: { tool_policy: "ask" } });
  const state: DeliveryOutcome = gateway.eventState("evt");
  return { ready: gateway.ready(), state, activity: { ...gateway.activity(), ...chat.activity() } };
}
