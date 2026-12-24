import assert from "node:assert/strict";
import test from "node:test";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import {
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createGatewayRuntime,
  hostedDiagnostics,
  webhookHandler,
  writeManagedModels,
} from "../gateway/index.js";
import { parseRoute } from "../gateway/channels.js";
import { hostProblem } from "../gateway/diagnostics.js";
import { journalDirectory } from "../gateway/journal.js";
import { frameInbound, systemContext } from "../gateway/prompts.js";

const identity = {
  id: "agent-test",
  agentHandle: "agent",
  phoneNumber: { number: "+12025550101" },
  async listTextConversations() {
    return [
      {
        id: "thread-a",
        isGroup: false,
        remotePhoneNumber: "+12025550102",
        participants: ["+12025550102"],
      },
    ];
  },
};
const sms = (id, text = "Hi") => ({
  id: "evt-" + id,
  event_type: "text.received",
  data: {
    text_message: {
      id,
      conversation_id: "thread-a",
      direction: "inbound",
      text,
      sender_phone_number: "+12025550102",
      local_phone_number: identity.phoneNumber.number,
    },
  },
});
const computer = (id, type = "computer.failed", computerId = "cmp-1") => ({
  id: "evt-" + id,
  event_type: type,
  timestamp: "2026-12-04T10:00:00Z",
  data: {
    computer_id: computerId,
    identity_id: identity.id,
    agent_handle: "agent",
    state: "failed",
    failure_category: "boot_failed",
  },
});

async function until(check) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail("Timed out");
    await delay(5);
  }
}

test("computer events route to one conversation per computer, never a contact's", () => {
  const first = parseRoute(computer("1"), identity);
  const repeat = parseRoute(computer("2", "computer.started"), identity);
  const other = parseRoute(computer("3", "computer.failed", "cmp-2"), identity);
  assert.equal(first.channel, "computer");
  assert.equal(first.thread, repeat.thread);
  assert.notEqual(first.thread, other.thread);
  assert.notEqual(first.thread, parseRoute(sms("1"), identity).thread);
  assert.equal(first.person, null);
  assert.equal(first.noControls, true);
  assert.match(
    first.text,
    /computer\.failed[\s\S]*cmp-1[\s\S]*boot_failed[\s\S]*2026-12-04T10:00:00Z/,
  );
  const untimed = computer("7");
  delete untimed.timestamp;
  assert.equal(parseRoute(untimed, identity).thread, first.thread);
  // Sender allowlists name people; a computer report is not from one.
  assert.ok(parseRoute(computer("4"), identity, ["+12025550199"]));
  const foreign = computer("5");
  foreign.data.identity_id = "another-agent";
  assert.equal(parseRoute(foreign, identity), null);
  assert.equal(parseRoute(computer("6", "computer.rebooted"), identity), null);
  const frame = frameInbound(first);
  assert.match(frame, /^\[inkbox:computer computer_id=cmp-1\]/);
  assert.match(frame, /not delivered to anyone/);
  assert.match(systemContext({}, first), /report about one of your computers/);
});

test(
  "computer reports share their computer's session, run unattended and send no reply",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const turns = [];
    let replies = 0;
    const runtime = createGatewayRuntime(
      { home, allowedSenders: ["+12025550102"] },
      {
        identity,
        client: {},
        async turn(_, route, file, _signal, ask) {
          let history = "";
          try {
            history = await readFile(file, "utf8");
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          turns.push({ text: route.text, history, unattended: ask.unattended });
          await writeFile(file, history + route.conversation + ";");
          return "Restarting it.";
        },
        async reply() {
          replies++;
        },
      },
    );
    try {
      runtime.acceptVerified(computer("1"));
      await until(() => runtime.eventState("evt-1") === "done");
      runtime.acceptVerified(computer("2", "computer.started"));
      await until(() => runtime.eventState("evt-2") === "done");
      runtime.acceptVerified(computer("3", "computer.failed", "cmp-2"));
      await until(() => runtime.eventState("evt-3") === "done");
      assert.deepEqual(
        turns.map((turn) => [turn.history, turn.unattended]),
        [
          ["", true],
          ["cmp-1;", true],
          ["", true],
        ],
      );
      assert.equal(replies, 0);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "a hosted delivery reports pending until its turn is answered, once per event",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const release = Promise.withResolvers();
    let turns = 0;
    const runtime = createGatewayRuntime(
      { home },
      {
        identity,
        client: {},
        async turn(_, route, file) {
          turns++;
          await release.promise;
          await writeFile(file, route.text);
          return "Hello.";
        },
        async reply() {},
      },
    );
    try {
      assert.equal(runtime.outcome("evt-1"), "absent");
      assert.equal(runtime.dispatch(sms("1")), "pending");
      assert.equal(runtime.dispatch(sms("1")), "pending");
      assert.deepEqual(runtime.activity(), { pending: 1, uncertain: 0 });
      assert.throws(() => runtime.quarantine("evt-1"), /active work/);
      release.resolve();
      await until(() => runtime.outcome("evt-1") === "completed");
      assert.equal(turns, 1);
      assert.deepEqual(runtime.activity(), { pending: 0, uncertain: 0 });
      // Nothing to do settles at once; a notice never takes on its reply's failure.
      assert.equal(runtime.dispatch({ ...sms("2"), event_type: "text.sent" }), "completed");
      assert.equal(
        runtime.dispatch({
          id: "evt-notice",
          event_type: "text.delivery_failed",
          data: { text_message: { id: "missing", direction: "outbound" } },
        }),
        "completed",
      );
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "a hosted dispatch that cannot record its link admits no job",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    let turns = 0;
    const runtime = createGatewayRuntime(
      { home },
      {
        identity,
        client: {},
        async turn(_, route, file) {
          turns++;
          await writeFile(file, route.text);
          return "Hello.";
        },
        async reply() {},
      },
    );
    const db = new DatabaseSync(
      join(journalDirectory({ home }, identity), "inbox.sqlite"),
    );
    try {
      db.exec(
        "CREATE TRIGGER interrupt BEFORE INSERT ON dispatches BEGIN SELECT RAISE(ABORT, 'interrupted'); END",
      );
      assert.throws(() => runtime.dispatch(sms("1")), /interrupted/);
      // Nothing is left for the restart queue to run behind a quarantined delivery.
      assert.equal(runtime.eventState("evt-1"), "unknown");
      await delay(50);
      assert.equal(turns, 0);
      db.exec("DROP TRIGGER interrupt");
      assert.equal(runtime.dispatch(sms("1")), "pending");
      await until(() => runtime.outcome("evt-1") === "completed");
      assert.equal(turns, 1);
    } finally {
      db.close();
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "a hosted call report stays pending until its follow-up is sent",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const sent = Promise.withResolvers();
    const followUps = [];
    const runtime = createGatewayRuntime(
      { home },
      {
        identity,
        client: {},
        async turn(_, route, file) {
          await writeFile(file, route.text);
          return "Following up on our call.";
        },
        async reply(route, text) {
          await sent.promise;
          followUps.push([route.channel, route.sender, text]);
        },
      },
    );
    try {
      const event = {
        id: "evt-call",
        event_type: "call.ended",
        data: {
          call: {
            id: "call-1",
            mode: "hosted_agent",
            direction: "inbound",
            status: "completed",
            remote_phone_number: "+12025550102",
          },
        },
      };
      assert.equal(runtime.dispatch(event), "pending");
      await delay(50);
      assert.equal(runtime.outcome("evt-call"), "pending");
      sent.resolve();
      await until(() => runtime.outcome("evt-call") === "completed");
      assert.deepEqual(followUps, [
        ["sms", "+12025550102", "Following up on our call."],
      ]);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "a model refusal fails the delivery with its code; an interrupted turn is uncertain until quarantined",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const deps = {
      identity,
      client: {},
      async turn(_, route, _file, signal) {
        if (route.text === "refuse") throw hostProblem("pi-auth");
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          }),
        );
      },
      async reply() {},
    };
    let runtime = createGatewayRuntime({ home }, { ...deps, logger: { error() {} } });
    try {
      runtime.dispatch(sms("1", "refuse"));
      await until(() => runtime.outcome("evt-1") !== "pending");
      assert.deepEqual(runtime.outcome("evt-1"), {
        state: "failed",
        code: "model_auth_failed",
      });
      runtime.dispatch(sms("2", "hang"));
      await until(() => runtime.eventState("evt-2") === "running");
      await runtime.close();
      runtime = createGatewayRuntime({ home }, { ...deps, logger: { error() {} } });
      assert.equal(runtime.outcome("evt-2"), "uncertain");
      assert.deepEqual(runtime.activity(), { pending: 0, uncertain: 1 });
      runtime.quarantine("evt-2");
      assert.equal(runtime.outcome("evt-2"), "failed");
      assert.deepEqual(runtime.activity(), { pending: 0, uncertain: 0 });
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("verified events go to the delivery owner, which answers the sender", async () => {
  const admitted = [];
  let answer = { status: 202, body: { receipt: "r-1" } };
  const server = createServer(
    webhookHandler(
      "test-secret",
      () => assert.fail("The owner admits events"),
      async (event) => {
        admitted.push(event);
        return answer;
      },
    ),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/webhook";
  const post = () => {
    const body = JSON.stringify(computer("1"));
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", "test-secret")
      .update("request." + timestamp + "." + body)
      .digest("hex");
    return fetch(url, {
      method: "POST",
      body,
      headers: {
        "x-inkbox-signature": "sha256=" + signature,
        "x-inkbox-timestamp": timestamp,
        "x-inkbox-request-id": "request",
      },
    });
  };
  try {
    const accepted = await post();
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { receipt: "r-1" });
    assert.equal(admitted[0].provider, "inkbox");
    assert.equal(admitted[0].verified, true);
    assert.equal(admitted[0].eventType, "computer.failed");
    assert.equal(admitted[0].body.id, "evt-1");
    answer = false;
    assert.equal((await post()).status, 500);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("managed models add a gateway provider and select it, keeping other settings", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "inkbox-pi-agent-"));
  try {
    await writeFile(
      join(agentDir, "models.json"),
      JSON.stringify({ providers: { local: { baseUrl: "http://x" } } }),
    );
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({ theme: "dark", defaultProvider: "local" }),
    );
    assert.deepEqual(
      writeManagedModels({
        agentDir,
        provider: "anthropic",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "$key",
        models: ["model-a", "model-b"],
        model: "model-b",
      }),
      { provider: "inkbox", model: "model-b" },
    );
    const models = JSON.parse(await readFile(join(agentDir, "models.json")));
    assert.deepEqual(models.providers.local, { baseUrl: "http://x" });
    assert.deepEqual(models.providers.inkbox, {
      name: "Inkbox",
      baseUrl: "http://127.0.0.1:9",
      api: "anthropic-messages",
      apiKey: "$$key",
      models: ["model-a", "model-b"].map((id) => ({
        id,
        name: id,
        input: ["text", "image"],
      })),
    });
    assert.deepEqual(JSON.parse(await readFile(join(agentDir, "settings.json"))), {
      theme: "dark",
      defaultProvider: "inkbox",
      defaultModel: "model-b",
    });
    assert.equal((await stat(join(agentDir, "models.json"))).mode & 0o777, 0o600);
    writeManagedModels({
      agentDir,
      provider: "openai",
      baseUrl: "http://127.0.0.1:9/v1/",
      apiKey: "key",
      models: ["model-c"],
    });
    const openai = JSON.parse(await readFile(join(agentDir, "models.json")))
      .providers.inkbox;
    assert.equal(openai.baseUrl, "http://127.0.0.1:9/v1");
    assert.equal(openai.api, "openai-responses");
    assert.deepEqual(openai.compat, { supportsStrictMode: true });
    for (const options of [
      { provider: "other", models: ["m"] },
      { provider: "openai", models: ["m"], model: "other" },
      { provider: "openai", models: [] },
    ])
      assert.throws(() =>
        writeManagedModels({
          agentDir,
          baseUrl: "http://127.0.0.1:9/v1",
          apiKey: "key",
          ...options,
        }),
      );
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});

test("hosted diagnostics read the runtime's recent report instead of local webhook settings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "inkbox-pi-diag-"));
  const file = join(dir, "diagnostics.json");
  const env = {
    INKBOX_HOSTED_MODE: "1",
    INKBOX_DIAGNOSTICS_FILE: file,
  };
  try {
    assert.equal(hostedDiagnostics("agent", "pi", "key", {}), null);
    const missing = hostedDiagnostics("agent", "pi", "key", env);
    assert.equal(missing.ready, false);
    const report = {
      version: 1,
      identity: "agent",
      harness: "pi",
      ready: true,
      signing_key_configured: true,
      observed_at: Date.now() / 1000,
      pid: process.pid,
    };
    await writeFile(file, JSON.stringify(report), { mode: 0o600 });
    assert.equal(hostedDiagnostics("@agent", "pi", "key", env).ready, true);
    assert.equal(hostedDiagnostics("@agent", "pi", undefined, env).ready, false);
    const terminal = hostedDiagnostics("@agent", "pi", undefined, {
      ...env,
      INKBOX_DIAGNOSTIC_CONTEXT: "terminal",
    });
    assert.equal(terminal.context, "terminal");
    assert.equal(terminal.ready, true);
    assert.equal(hostedDiagnostics("@agent", "opencode", "key", env).ready, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("managed catalog replaces stale models and keeps credentials out of the files", async () => {
  const agentDir = await mkdtemp(join(tmpdir(), "inkbox-pi-catalog-"));
  try {
    const options = { agentDir, baseUrl: "http://127.0.0.1:9/v1", provider: "anthropic" };
    const routes = [
      { id: "sonnet", provider: "anthropic", protocol: "messages", context_window: 200000, max_output_tokens: 8192 },
      { id: "sol", provider: "openai", protocol: "responses", context_window: 400000, max_output_tokens: 8192 },
      { id: "flash", provider: "deepseek", protocol: "chat_completions", context_window: 128000, max_output_tokens: 4096 },
    ];
    const models = routes.map((route) => route.id);
    writeManagedModels({ ...options, models, routes });
    const load = async () => JSON.parse(await readFile(join(agentDir, "models.json"))).providers.inkbox;
    const managed = await load();
    assert.equal(managed.apiKey, "$COMPUTERS_PI_GATEWAY_KEY");
    assert.deepEqual(managed.models.map((entry) => entry.api),
      ["anthropic-messages", "openai-responses", "openai-completions"]);
    assert.equal(managed.models[0].baseUrl, "http://127.0.0.1:9");
    assert.equal(managed.models[1].baseUrl, options.baseUrl);
    assert.equal(managed.models[1].compat.supportsStrictMode, true);
    assert.equal(managed.models[2].contextWindow, 128000);
    assert.equal(managed.models[2].maxTokens, 4096);
    assert.throws(() => writeManagedModels({
      ...options, models, routes: [{ ...routes[0], protocol: "responses" }, ...routes.slice(1)],
    }));
    assert.throws(() => writeManagedModels({ ...options, models, routes, model: "flash" }));
    assert.throws(() => writeManagedModels({ ...options, models, routes, apiKey: "unused" }));
    writeManagedModels({
      ...options, provider: "openrouter", models: ["or-google-gemini-4-neon"],
      routes: [{ ...routes[2], provider: "openrouter", id: "or-google-gemini-4-neon" }],
    });
    const next = await load();
    assert.deepEqual(next.models.map((entry) => entry.id), ["or-google-gemini-4-neon"]);
    assert.equal(next.api, "openai-completions");
  } finally {
    await rm(agentDir, { recursive: true, force: true });
  }
});
