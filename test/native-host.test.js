import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createChatHost,
  startGateway,
  writeManagedModels,
} from "../gateway/index.js";
import { checkPiModel } from "../gateway/preflight.js";

// The real Pi binary behind the hosted runtime: managed models from
// models.json, one long-lived RPC process for chat, and the hosted gateway.
// A loopback server stands in for the model gateway and the Inkbox API.

const MODELS = ["model-a", "model-b"];
const GATEWAY_KEY = "gateway-key";
const API_KEY = "fixture-key";
const identity = {
  id: "agent",
  agent_handle: "fixture",
  organization_id: "organization",
};

function sse(res, events) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const event of events)
    res.write("event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n");
  res.end();
}

// One Anthropic Messages stream: final text, or { name, input } for a tool call.
function anthropicStep(res, step, index) {
  const block =
    typeof step === "string"
      ? [
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: step } },
        ]
      : [
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "toolu_" + index, name: step.name, input: {} },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(step.input) },
          },
        ];
  sse(res, [
    {
      type: "message_start",
      message: {
        id: "msg_" + index,
        type: "message",
        role: "assistant",
        model: "fixture",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    ...block,
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: typeof step === "string" ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]);
}

const userTexts = (request) =>
  request.messages
    .filter((message) => message.role === "user")
    .flatMap((message) =>
      typeof message.content === "string"
        ? [message.content]
        : message.content.filter((part) => part.type === "text").map((part) => part.text),
    );

async function fixture(t, provider = "anthropic", { signingKeyConfigured = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), "pi-native-"));
  const workspace = join(home, "workspace");
  const agentDir = join(home, "agent");
  mkdirSync(workspace);
  const requests = [];
  const script = [];
  const hold = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const url = new URL(req.url, "http://localhost");
    const json = (value, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/v1/responses") {
      requests.push(JSON.parse(raw));
      return json({ error: { message: "fixture ends here" } }, 400);
    }
    if (url.pathname === "/v1/messages") {
      assert.equal(req.headers["x-api-key"], GATEWAY_KEY);
      const body = JSON.parse(raw);
      requests.push(body);
      const step = script.shift() ?? "Nothing more.";
      // A held step answers only when the client gives up on it.
      if (step === "hold") return hold.push(res);
      return anthropicStep(res, step, requests.length);
    }
    if (req.headers["x-api-key"] !== API_KEY) return json({}, 401);
    if (url.pathname === "/api/whoami")
      return json({ auth_type: "api_key", auth_subtype: "api_key.agent_scoped.claimed" });
    if (url.pathname === "/api/v1/identities" || url.pathname === "/api/v1/identities/")
      return json([identity]);
    if (url.pathname === "/api/v1/identities/fixture") return json(identity);
    if (url.pathname === "/api/v1/identities/fixture/signing-key")
      return json({ configured: signingKeyConfigured });
    if (url.pathname.startsWith("/api/v1/slack/")) return json({ connections: [] });
    json({ detail: "Unexpected fixture request: " + url.pathname }, 404);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const saved = { ...process.env };
  Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" });
  t.after(async () => {
    for (const key of ["HOME", "PI_CODING_AGENT_DIR", "PI_OFFLINE"])
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    for (const res of hold) res.destroy();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(home, { recursive: true, force: true });
  });
  writeManagedModels({
    provider,
    baseUrl: origin + "/v1",
    apiKey: GATEWAY_KEY,
    models: MODELS,
  });
  const config = {
    home,
    identity: "fixture",
    apiKey: API_KEY,
    signingKey: "test-signing-key",
    baseUrl: origin,
    projectDirectory: workspace,
    piBin: resolve("node_modules/.bin/pi"),
  };
  return { config, workspace, requests, script, hold };
}

const cursors = new Map();
// Polls like the hosted owner until the run settles or asks a question.
async function settle(host, runId) {
  const events = [];
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    let after = cursors.get(runId) ?? 0;
    const page = host.poll(runId, after);
    events.push(...page.events);
    after = page.events.at(-1)?.seq ?? after;
    cursors.set(runId, after);
    if (page.done && after === page.last_seq) return { ...page, events };
    if (page.requests.length) return { ...page, events };
    await delay(20);
  }
  assert.fail("Run did not settle: " + runId);
}

test(
  "managed models select the gateway provider for gateway turns",
  { timeout: 60_000 },
  async (t) => {
    const { config } = await fixture(t);
    await checkPiModel(config);
  },
);

test(
  "chat runs in one long-lived Pi process with approvals, history, model choice and cancellation",
  { timeout: 120_000 },
  async (t) => {
    const { config, workspace, requests, script, hold } = await fixture(t);
    const host = createChatHost({ ...config, models: MODELS, instructions: "Hosted instructions." });
    t.after(() => host.close());
    assert.throws(() =>
      host.start({ run_id: "bad", session_id: "s", prompt: "hi", model: "other" }),
    );

    script.push({ name: "bash", input: { command: "echo approved > approved.txt" } }, "Done once.");
    const first = { run_id: "r1", session_id: "s1", prompt: "First request", model: "model-a" };
    host.start(first);
    host.start(first);
    assert.throws(() => host.start({ ...first, prompt: "changed" }), /Conflicting/);
    assert.throws(() => host.start({ ...first, run_id: "r1b" }), /admission/);
    let page = await settle(host, "r1");
    assert.equal(page.done, false);
    assert.equal(page.requests.length, 1);
    assert.equal(page.requests[0].payload.kind, "approval");
    assert.match(page.requests[0].payload.detail, /echo approved > approved\.txt/);
    assert.deepEqual(page.requests[0].payload.decisions, ["approve_once", "deny"]);
    assert.deepEqual(host.activity(), { browser: 1 });
    const pid = host.child.pid;
    host.respond("r1", page.requests[0].id, { decision: "approve_once" });
    const events = page.events;
    page = await settle(host, "r1");
    events.push(...page.events);
    assert.equal(page.failed, false);
    assert.ok(existsSync(join(workspace, "approved.txt")));
    assert.deepEqual(
      events.filter((event) => event.type.startsWith("tool.")).map((event) => [event.type, event.data.title, event.data.status]),
      [
        ["tool.started", "bash", "running"],
        ["tool.completed", "bash", "completed"],
      ],
    );
    const completed = events.filter((event) => event.type === "message.completed");
    assert.deepEqual(completed.at(-1).data.content, [{ type: "text", text: "Done once." }]);
    assert.equal(
      events
        .filter((event) => event.type === "message.delta" && event.data.id === completed.at(-1).data.id)
        .map((event) => event.data.text)
        .join(""),
      "Done once.",
    );
    assert.match(JSON.stringify(requests[0].system), /Hosted instructions\./);
    assert.match(JSON.stringify(requests[0].system), /# Future reminders/);
    assert.match(JSON.stringify(requests[0].system), /inkbox_schedule_create/);
    assert.equal(requests[0].model, "model-a");
    host.release("r1");

    // The same session keeps its history; another session starts empty.
    script.push("Second answer.");
    host.start({ run_id: "r2", session_id: "s1", prompt: "Second request", model: "model-b" });
    assert.equal((await settle(host, "r2")).failed, false);
    const history = userTexts(requests.at(-1));
    assert.ok(history.includes("First request") && history.includes("Second request"));
    assert.equal(requests.at(-1).model, "model-b");

    script.push({ name: "bash", input: { command: "echo yolo > yolo.txt" } }, "Ran it.");
    host.start({ run_id: "r3", session_id: "s2", prompt: "Other session", model: "model-a", options: { tool_policy: "yolo" } });
    page = await settle(host, "r3");
    assert.equal(page.failed, false);
    assert.deepEqual(page.requests, []);
    assert.ok(existsSync(join(workspace, "yolo.txt")));
    assert.ok(!userTexts(requests.at(-1)).includes("First request"));

    script.push("hold");
    host.start({ run_id: "r4", session_id: "s1", prompt: "Long request", model: "model-a" });
    host.start({ run_id: "r5", session_id: "s3", prompt: "Queued request", model: "model-a" });
    while (!hold.length) await delay(20);
    await host.cancel("r5");
    assert.equal(host.poll("r5").cancelled, true);
    assert.equal(host.poll("r5").done, true);
    await host.cancel("r4");
    page = host.poll("r4");
    assert.equal(page.done, true);
    assert.equal(page.cancelled, true);
    assert.equal(page.failed, false);
    assert.equal(host.child.pid, pid);
    assert.deepEqual(host.activity(), { browser: 0 });
  },
);

test(
  "a hosted gateway without an identity signing key listens locally, leaves subscriptions alone and runs admitted computer reports",
  { timeout: 120_000 },
  async (t) => {
    const { config, requests, script } = await fixture(t, "anthropic", { signingKeyConfigured: false });
    const probe = createServer();
    probe.listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = probe.address().port;
    await new Promise((done) => probe.close(done));
    const admitted = [];
    const gateway = await startGateway({
      ...config,
      port,
      localDelivery: true,
      subscriptionsManagedExternally: true,
      logger: { error() {} },
      admitVerified: async (event) => {
        admitted.push(event.body);
        return { status: 202, body: { accepted: true } };
      },
    });
    t.after(() => gateway.close());
    assert.equal(gateway.publicUrl, "");
    assert.equal(gateway.ready(), true);
    const event = {
      id: "evt_" + "a".repeat(64),
      event_type: "computer.failed",
      timestamp: "2026-12-04T10:00:00Z",
      data: {
        computer_id: "cmp-1",
        identity_id: identity.id,
        agent_handle: "fixture",
        state: "failed",
        failure_category: "boot_failed",
      },
    };
    const body = JSON.stringify(event);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", config.signingKey)
      .update("request." + timestamp + "." + body)
      .digest("hex");
    const response = await fetch("http://127.0.0.1:" + port + "/webhook", {
      method: "POST",
      body,
      headers: {
        "x-inkbox-signature": "sha256=" + signature,
        "x-inkbox-timestamp": timestamp,
        "x-inkbox-request-id": "request",
      },
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { accepted: true });
    assert.deepEqual(admitted, [event]);
    await assert.rejects(
      gateway.dispatchVerified("evt-other", { provider: "inkbox", verified: true, body: event }),
    );
    script.push("[SILENT]");
    const verified = { provider: "inkbox", verified: true, eventType: event.event_type, body: event, headers: {} };
    assert.equal(await gateway.dispatchVerified(event.id, verified), "pending");
    const deadline = Date.now() + 60_000;
    while (gateway.eventState(event.id) === "pending" && Date.now() < deadline) await delay(50);
    assert.equal(gateway.eventState(event.id), "completed");
    assert.equal(await gateway.dispatchVerified(event.id, verified), "completed");
    assert.deepEqual(gateway.activity(), { pending: 0, uncertain: 0 });
    assert.equal(requests.length, 1);
    assert.match(userTexts(requests[0]).join("\n"), /\[inkbox:computer computer_id=cmp-1\][\s\S]*boot_failed/);
  },
);

test(
  "managed OpenAI models send every tool with an explicit strict flag",
  { timeout: 60_000 },
  async (t) => {
    const { config, requests } = await fixture(t, "openai");
    const host = createChatHost({ ...config, models: MODELS });
    t.after(() => host.close());
    host.start({ run_id: "r", session_id: "s", prompt: "hi", model: "model-a" });
    const deadline = Date.now() + 30_000;
    while (!host.poll("r").done && Date.now() < deadline) await delay(20);
    const tools = requests[0]?.tools ?? [];
    assert.ok(tools.some((tool) => tool.name === "bash"));
    for (const tool of tools)
      assert.equal(typeof tool.strict, "boolean", tool.name + " has no strict flag");
    assert.equal(tools.find((tool) => tool.name === "bash").strict, true);
  },
);
