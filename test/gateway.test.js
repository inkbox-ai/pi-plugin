import { conversationTest } from "./fixtures/conversation.js";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { webhookHandler, createGatewayRuntime } from "../gateway/index.js";
import { parseRoute, sendReply, subscribe } from "../gateway/channels.js";

const identity = {
  id: "agent-test",
  phoneNumber: { number: "+12025550101" },
  imessageEnabled: true,
  async listTextConversations() {
    return ["thread-a", "thread-b"].map((id) => ({
      id,
      isGroup: false,
      remotePhoneNumber: "+12025550102",
      participants: ["+12025550102"],
    }));
  },
};
const sms = (id, text = "Hi", conversation = "thread-a") => ({
  id: "evt-" + id,
  event_type: "text.received",
  data: {
    text_message: {
      id,
      conversation_id: conversation,
      direction: "inbound",
      text,
      sender_phone_number: "+12025550102",
      local_phone_number: identity.phoneNumber.number,
    },
  },
});

test("signed ingress rejects changed bytes before admission", async () => {
  const seen = [];
  const server = createServer(
    webhookHandler("test-secret", (event) => seen.push(event.id)),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/webhook";
  const body = JSON.stringify(sms("1"));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", "test-secret")
    .update("request." + timestamp + "." + body)
    .digest("hex");
  const headers = {
    "x-inkbox-signature": "sha256=" + signature,
    "x-inkbox-timestamp": timestamp,
    "x-inkbox-request-id": "request",
  };
  try {
    assert.equal(
      (await fetch(url, { method: "POST", body, headers })).status,
      202,
    );
    assert.equal(
      (await fetch(url, { method: "POST", body: body + " ", headers })).status,
      401,
    );
    assert.deepEqual(seen, ["evt-1"]);
  } finally {
    await new Promise((done) => server.close(done));
  }
});

test("outbound, self, disallowed sender, STOP and other identities cannot wake Pi", () => {
  for (const change of [
    { direction: "outbound" },
    { sender_phone_number: identity.phoneNumber.number },
    { local_phone_number: "+12025550103" },
    { text: " STOP " },
    { sender_access: "sponsored" },
  ]) {
    const event = sms("1");
    Object.assign(event.data.text_message, change);
    assert.equal(parseRoute(event, identity), null);
  }
  assert.equal(parseRoute(sms("1"), identity, ["another"]), null);
  const event = sms("1");
  event.event_type = "call.ended";
  assert.equal(parseRoute(event, identity), null);
});

test("gateway durably resumes only the originating conversation and suppresses replays", async () => {
  const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
  const received = [];
  const config = { home, baseUrl: "https://example.com" };
  let sent = Promise.withResolvers();
  const deps = {
    identity,
    client: {},
    async turn(_, route, file) {
      let lines = "";
      try {
        lines = await readFile(file, "utf8");
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      const answer = lines + route.text;
      await writeFile(file, answer, { mode: 0o600 });
      return answer;
    },
    async reply(route, answer, key) {
      received.push([route.conversation, answer, key]);
      sent.resolve();
    },
  };
  let runtime;
  try {
    runtime = createGatewayRuntime(config, deps);
    assert.throws(() => createGatewayRuntime(config, deps), /Another gateway/);
    runtime.acceptVerified(sms("1"));
    await sent.promise;
    await runtime.close();
    runtime = createGatewayRuntime(config, deps);
    assert.equal(runtime.acceptVerified(sms("1")), "duplicate");
    sent = Promise.withResolvers();
    runtime.acceptVerified(sms("2", "!"));
    await sent.promise;
    sent = Promise.withResolvers();
    runtime.acceptVerified(sms("3", "other", "thread-b"));
    await sent.promise;
    assert.deepEqual(
      received.map(([, text]) => text),
      ["Hi", "Hi!", "other"],
    );
    assert.notEqual(received[0][2], received[1][2]);
  } finally {
    await runtime?.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("reply routing is bound to the inbound group, never model-supplied destinations", async () => {
  const route = parseRoute(sms("1"), identity);
  let sent;
  await sendReply(
    route,
    "Reply",
    "stable",
    {},
    {
      ...identity,
      async sendText(args) {
        sent = args;
      },
    },
  );
  assert.deepEqual(sent, {
    conversationId: "thread-a",
    text: "Reply",
    idempotencyKey: "stable",
  });
});

test("subscription reconciliation preserves another URL and asks only for finished calls", async () => {
  const created = [];
  const client = {
    webhooks: {
      subscriptions: {
        async list() {
          return [
            {
              url: "https://example.org/webhook",
              eventTypes: ["text.received"],
              status: "active",
            },
            ...created,
          ];
        },
        async create(rec) {
          created.push({ ...rec, status: "active" });
        },
      },
    },
  };
  await subscribe(client, identity, "https://example.com/webhook");
  const n = created.length;
  assert.ok(n > 0);
  await subscribe(client, identity, "https://example.com/webhook");
  assert.equal(created.length, n);
  assert.deepEqual(
    created.flatMap((r) => r.eventTypes).filter((e) => e.startsWith("call.")),
    ["call.ended"],
  );
});

test(
  "only the conversation sender can cancel its active turn, without prompting Pi",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const started = Promise.withResolvers();
    const ownerReply = Promise.withResolvers();
    let otherReplies = 0;
    const prompts = [];
    const runtime = createGatewayRuntime(
      { home },
      {
        identity,
        client: {},
        async turn(_, route, _file, signal) {
          prompts.push(route.text);
          started.resolve();
          await new Promise((_, reject) =>
            signal.addEventListener(
              "abort",
              () => reject(new Error("aborted")),
              { once: true },
            ),
          );
        },
        async reply(route, answer) {
          if (route.message === "other") otherReplies++;
          if (route.message === "owner") ownerReply.resolve(answer);
        },
      },
    );
    try {
      runtime.acceptVerified(sms("first", "Can you help?"));
      await started.promise;
      runtime.acceptVerified(sms("second", "One more thing"));
      const other = sms("other", "/stop");
      other.data.text_message.sender_phone_number = "+12025550109";
      runtime.acceptVerified(other);
      while (runtime.eventState("evt-other") === "queued")
        await new Promise((r) => setTimeout(r, 5));
      assert.equal(runtime.eventState("evt-other"), "ignored");
      assert.equal(otherReplies, 0);
      assert.equal(runtime.eventState("evt-first"), "running");
      assert.equal(runtime.eventState("evt-second"), "queued");
      runtime.acceptVerified(sms("owner", "/cancel"));
      assert.match(await ownerReply.promise, /Stopped.*may remain/);
      // A started turn may already have acted; a waiting one never ran.
      assert.equal(runtime.eventState("evt-first"), "uncertain");
      assert.equal(runtime.eventState("evt-second"), "canceled");
      assert.deepEqual(prompts, ["Can you help?"]);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "/clear removes only this thread's retained Pi session",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    let sent = Promise.withResolvers();
    const calls = [];
    const runtime = createGatewayRuntime(
      { home },
      {
        identity,
        client: {},
        async turn(_, route, file) {
          let history = "";
          try {
            history = await readFile(file, "utf8");
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
          calls.push([route.text, history]);
          await writeFile(file, route.text);
          return "OK";
        },
        async reply(_, answer) {
          sent.resolve(answer);
        },
      },
    );
    try {
      for (const [id, text] of [
        ["1", "secret"],
        ["2", "/status"],
        ["3", "/clear"],
        ["4", "hello"],
      ]) {
        sent = Promise.withResolvers();
        runtime.acceptVerified(sms(id, text));
        const answer = await sent.promise;
        if (text === "/status") assert.match(answer, /idle/);
        if (text === "/clear") assert.match(answer, /cleared/);
      }
      assert.deepEqual(calls, [
        ["secret", ""],
        ["hello", ""],
      ]);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "delivery callbacks racing the send response update the receipt, never send a second reply",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    let sends = 0;
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const runtime = createGatewayRuntime(
      { home },
      {
        identity,
        client: {},
        async turn(_, route, file) {
          await writeFile(file, route.text);
          return "Reply.";
        },
        async reply() {
          sends++;
          entered.resolve();
          await resume.promise;
          return { id: "sent-1" };
        },
      },
    );
    try {
      runtime.acceptVerified(sms("trigger"));
      await entered.promise;
      const receipt = {
        id: "receipt-1",
        event_type: "text.delivery_unconfirmed",
        data: {
          text_message: {
            id: "sent-1",
            direction: "outbound",
            local_phone_number: identity.phoneNumber.number,
          },
        },
      };
      assert.equal(runtime.acceptVerified(receipt), "accepted");
      assert.equal(runtime.acceptVerified(receipt), "duplicate");
      resume.resolve();
      while (runtime.eventState("evt-trigger") === "reply")
        await new Promise((r) => setTimeout(r, 5));
      assert.equal(runtime.eventState("evt-trigger"), "uncertain");
      assert.equal(runtime.eventState(receipt.id), "uncertain");
      runtime.acceptVerified({
        ...receipt,
        id: "receipt-2",
        event_type: "text.delivery_failed",
      });
      assert.equal(runtime.eventState("evt-trigger"), "failed");
      assert.equal(runtime.eventState(receipt.id), "failed");
      assert.equal(sends, 1);
    } finally {
      resume.resolve();
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "external agent events capture results without outgoing replies; scripts are reported, not run",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const reports = [],
      turns = [];
    const client = {
      inbound: {
        async reportInboundEventResult(...args) {
          reports.push(args);
        },
      },
    };
    const runtime = createGatewayRuntime(
      { home, allowedSenders: ["src-test"] },
      {
        identity,
        client,
        async turn(_, route, file) {
          turns.push(route.text);
          await writeFile(file, "conversation");
          return "Captured.";
        },
        async reply() {
          assert.fail("No reply destination exists for an external request.");
        },
      },
    );
    const event = (id, handler) => ({
      id: "evt-" + id,
      event_type: "inbound.received",
      data: {
        source: {
          id: "src-test",
          name: "sensor",
          instructions: "Summarize this event.",
        },
        handler,
        event_id: "ev-test",
        delivery_id: id,
        signature_verified: false,
        request: {
          method: "POST",
          content_type: "text/plain",
          body_encoding: "utf8",
          body: "data",
        },
      },
    });
    try {
      const first = event("delivery-a", { type: "agent" });
      assert.equal(runtime.acceptVerified(first), "accepted");
      assert.equal(runtime.acceptVerified(first), "duplicate");
      while (
        runtime.eventState(first.id) === "queued" ||
        runtime.eventState(first.id) === "reply"
      )
        await new Promise((r) => setTimeout(r, 5));
      assert.equal(runtime.eventResult(first.id), "Captured.");
      const { inspectJournal } = await import("../gateway/journal.js");
      assert.equal(
        inspectJournal({ home }, identity, first.id).result,
        "Captured.",
      );
      assert.equal(inspectJournal({ home }, identity).counts.done, 1);
      assert.deepEqual(inspectJournal({ home }, { id: "other" }, first.id), {
        state: "unknown",
      });
      assert.equal(turns.length, 1);
      assert.equal(JSON.parse(turns[0]).senderSignatureVerified, false);
      const second = event("delivery-b", {
        type: "script",
        command: "do-not-run",
      });
      runtime.acceptVerified(second);
      while (runtime.eventState(second.id) === "report")
        await new Promise((r) => setTimeout(r, 5));
      assert.equal(runtime.eventState(second.id), "failed");
      assert.equal(turns.length, 1);
      assert.equal(reports.length, 1);
      assert.equal(reports[0][3].deliveryId, "delivery-b");
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "under yolo, a failed external turn that may have acted is reported, not run again",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const reports = [];
    let turns = 0;
    const runtime = createGatewayRuntime(
      { home, yolo: true },
      {
        identity,
        client: {
          inbound: {
            async reportInboundEventResult(...args) {
              reports.push(args);
            },
          },
        },
        async turn() {
          turns += 1;
          throw Object.assign(new Error("turn failed"), { category: "pi-turn" });
        },
        async reply() {
          assert.fail("No reply destination exists for an external request.");
        },
        logger: { error() {} },
      },
    );
    const event = {
      id: "evt-yolo-external",
      event_type: "inbound.received",
      data: {
        source: { id: "src-test", name: "sensor", instructions: "Act on it." },
        handler: { type: "agent" },
        event_id: "ev-test",
        delivery_id: "delivery-yolo",
        signature_verified: true,
        request: {
          method: "POST",
          content_type: "text/plain",
          body_encoding: "utf8",
          body: "data",
        },
      },
    };
    try {
      runtime.acceptVerified(event);
      while (!["failed", "uncertain", "done"].includes(runtime.eventState(event.id)))
        await new Promise((r) => setTimeout(r, 5));
      assert.equal(runtime.eventState(event.id), "failed");
      assert.equal(turns, 1);
      assert.equal(reports.length, 1);
      assert.equal(reports[0][3].status, "failed");
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "a model call refused for account reasons is answered once with the SDK's reply; other model failures send nothing",
  { timeout: 5000 },
  async () => {
    const { MODEL_REFUSAL_REPLIES } = await import("@inkbox/sdk");
    const { modelFailure } = await import("../gateway/diagnostics.js");
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const sent = [];
    let detail;
    const runtime = createGatewayRuntime(
      { home },
      {
        identity,
        client: {},
        async turn() {
          throw Object.assign(modelFailure(detail), { started: false });
        },
        async reply(route, answer) {
          sent.push([route.channel, answer]);
        },
        logger: { error() {} },
      },
    );
    try {
      detail =
        '402 {"error":{"code":"payment_required","reason":"included_credits_exhausted","message":"payment required: included_credits_exhausted"}}';
      runtime.acceptVerified(sms("refused", "Hi", "thread-a"));
      while (!["failed", "done"].includes(runtime.eventState("evt-refused")))
        await new Promise((r) => setTimeout(r, 5));
      assert.deepEqual(sent, [["sms", MODEL_REFUSAL_REPLIES.included_credits_exhausted]]);
      // The reply went out, but the turn is still a failed model call.
      assert.equal(runtime.eventState("evt-refused"), "failed");
      const { inspectJournal } = await import("../gateway/journal.js");
      assert.equal(
        inspectJournal({ home }, identity, "evt-refused").category,
        "pi-quota",
      );
      detail = '429 {"error":{"type":"rate_limit_error","message":"Rate limited"}}';
      runtime.acceptVerified(sms("limited", "Hi", "thread-b"));
      while (!inspectJournal({ home }, identity, "evt-limited").category)
        await new Promise((r) => setTimeout(r, 5));
      // Retried later as before; nothing is sent for it.
      assert.equal(runtime.eventState("evt-limited"), "queued");
      assert.equal(sent.length, 1);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "an agent task refused for account reasons fails with the SDK's reply",
  { timeout: 5000 },
  async () => {
    const { MODEL_REFUSAL_REPLIES } = await import("@inkbox/sdk");
    const { modelFailure } = await import("../gateway/diagnostics.js");
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const answered = Promise.withResolvers();
    const runtime = createGatewayRuntime(
      { home },
      {
        identity: {
          ...identity,
          async a2aTask() {
            return {
              id: "task",
              contextId: "context",
              state: "working",
              caller: { identityId: "peer", handle: "peer" },
              target: { identityId: identity.id },
              messages: [
                { messageId: "m1", role: "caller", parts: [{ text: "Run it" }] },
              ],
            };
          },
        },
        client: {},
        async turn() {
          throw Object.assign(
            modelFailure("model key invalid: customer_model_key_rejected"),
            { started: false },
          );
        },
        async reply(route, answer) {
          answered.resolve([route.channel, answer]);
        },
        logger: { error() {} },
      },
    );
    try {
      runtime.acceptVerified({
        id: "evt-task",
        event_type: "a2a.task.message",
        data: {
          task_id: "task",
          context_id: "context",
          message_id: "m1",
          caller: { identity_id: "peer", handle: "peer" },
          parts: [{ text: "Run it" }],
        },
      });
      const [channel, answer] = await answered.promise;
      assert.equal(channel, "a2a");
      assert.deepEqual(JSON.parse(answer), {
        intent: "fail",
        text: MODEL_REFUSAL_REPLIES.customer_model_key_rejected,
      });
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "SMS controls are ignored after hydration identifies a group MMS",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    let prompts = 0,
      replies = 0;
    const runtime = createGatewayRuntime(
      { home },
      {
        client: {},
        identity: {
          ...identity,
          async listTextConversations() {
            return [
              {
                id: "thread-a",
                isGroup: true,
                participants: ["+12025550102", "+12025550109"],
              },
            ];
          },
        },
        async turn() {
          prompts++;
          throw new Error("Group control must not wake Pi");
        },
        async reply() {
          replies++;
        },
      },
    );
    try {
      const evt = sms("group-control", "/clear");
      evt.data.text_message.recipients = null;
      assert.equal(runtime.acceptVerified(evt), "accepted");
      while (runtime.eventState(evt.id) === "queued")
        await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(runtime.eventState(evt.id), "ignored");
      assert.equal(prompts, 0);
      assert.equal(replies, 0);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("narrowing the sender policy stops work that was queued before restart", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "pi-revoke-sender-"));
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await rm(home, { recursive: true, force: true });
  });
  const config = { home, baseUrl: "https://example.com" };
  const deps = {
    identity,
    client: {},
    turn: () => assert.fail("revoked sender ran Pi"),
  };
  runtime = createGatewayRuntime(config, deps);
  assert.equal(runtime.acceptVerified(sms("pending")), "accepted");
  await runtime.close();
  runtime = createGatewayRuntime(
    { ...config, allowedSenders: ["+12025550999"] },
    deps,
  );
  for (
    let i = 0;
    i < 100 && runtime.eventState("evt-pending") !== "ignored";
    i++
  )
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(runtime.eventState("evt-pending"), "ignored");
});

test(
  "delivery updates are quiet, survive restart, and stay in the sender's conversation until consumed or cleared",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const notes = [];
    const deps = {
      identity,
      client: {},
      async turn(_, route, file) {
        notes.push(route.deliveryContext);
        await writeFile(file, route.text);
        return "Reply.";
      },
      async reply(route) {
        if (route.message === "refused")
          throw Object.assign(new Error("send refused"), { statusCode: 400 });
        return { id: "out-" + route.message };
      },
    };
    let runtime = createGatewayRuntime({ home }, deps);
    async function send(id, text, thread, terminal = "done") {
      const event = sms(id, text, thread);
      assert.equal(runtime.acceptVerified(event), "accepted");
      while (runtime.eventState(event.id) !== terminal)
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
    function notice(id, status, message) {
      assert.equal(
        runtime.acceptVerified({
          id,
          event_type: "text.delivery_" + status,
          data: {
            text_message: {
              id: "out-" + message,
              direction: "outbound",
              local_phone_number: identity.phoneNumber.number,
            },
          },
        }),
        "accepted",
      );
    }
    try {
      await send("initial");
      notice("uncertain", "unconfirmed", "initial");
      await runtime.close();
      runtime = createGatewayRuntime({ home }, deps);
      await send("other", "Hi", "thread-b");
      await send("ask");
      await send("again");
      notice("failure", "failed", "initial");
      await send("update");
      notice("earlier", "failed", "ask");
      await send("reset", "/clear");
      notice("late", "failed", "again");
      await send("new");
      assert.equal(notes.length, 6);
      assert.deepEqual(notes.slice(0, 2), [undefined, undefined]);
      assert.match(notes[2], /0 reported failed, 1 unconfirmed/);
      assert.equal(notes[3], undefined);
      assert.match(notes[4], /1 reported failed, 0 unconfirmed/);
      assert.equal(notes[5], undefined);
      await send("refused", "hello", "thread-a", "failed");
      await send("after-refused");
      assert.match(notes.at(-1), /1 reported failed, 0 unconfirmed/);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "standalone startup can journal ingress without starting a turn until the listener and subscriptions are ready",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-startup-"));
    const seen = [];
    const deps = {
      identity,
      client: {},
      async turn(_, route, file) {
        seen.push(route.message);
        await writeFile(file, "ready");
        return "okay";
      },
      async reply() {},
    };
    let runtime = createGatewayRuntime({ home }, deps, { paused: true });
    try {
      runtime.acceptVerified(sms("startup"));
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.deepEqual(seen, []);
      assert.equal(runtime.eventState("evt-startup"), "queued");
      await runtime.close(); // Failed listener setup.
      runtime = createGatewayRuntime({ home }, deps, { paused: true });
      assert.equal(runtime.eventState("evt-startup"), "queued");
      runtime.start();
      while (runtime.eventState("evt-startup") !== "done")
        await new Promise((resolve) => setTimeout(resolve, 5));
      assert.deepEqual(seen, ["startup"]);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test("one source message is admitted once, whichever session its sender resolves to", async () => {
  const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
  const runtime = createGatewayRuntime(
    { home },
    { identity, client: {}, turn: () => assert.fail("paused") },
    { paused: true },
  );
  try {
    const first = sms("1");
    const replay = { ...sms("1"), id: "evt-replay" };
    replay.data.contacts = [{ id: "contact-1", name: "Alex" }];
    const [anonymous, known] = [first, replay].map((event) =>
      parseRoute(event, identity),
    );
    assert.notEqual(anonymous.thread, known.thread);
    assert.equal(anonymous.source, known.source);
    assert.equal(runtime.acceptVerified(first), "accepted");
    assert.equal(runtime.acceptVerified(replay), "duplicate");
    assert.equal(runtime.eventState("evt-replay"), "queued");
  } finally {
    await runtime.close();
    await rm(home, { recursive: true, force: true });
  }
});

test(
  "a turn that fails after it started is recorded once and never rerun",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const logs = [],
      replied = [];
    let turns = 0;
    const runtime = createGatewayRuntime(
      { home },
      {
        identity,
        client: {},
        logger: {
          error(...args) {
            logs.push(args);
          },
        },
        async turn(_, route, file) {
          turns++;
          if (route.message === "broken")
            throw Object.assign(new Error("turn failed"), {
              detail: "extension did not load",
            });
          await writeFile(file, route.text);
          return "Fine.";
        },
        async reply(route) {
          replied.push(route.message);
        },
      },
    );
    try {
      runtime.acceptVerified(sms("broken"));
      while (runtime.eventState("evt-broken") !== "failed")
        await new Promise((r) => setTimeout(r, 5));
      assert.deepEqual(
        { ...runtime.lastFailure("evt-broken") },
        { attempt: 1, category: "event-processing" },
      );
      assert.ok(logs.some((args) => args.includes("extension did not load")));
      runtime.acceptVerified(sms("next"));
      while (runtime.eventState("evt-next") !== "done")
        await new Promise((r) => setTimeout(r, 5));
      assert.equal(turns, 2);
      assert.equal(runtime.eventState("evt-broken"), "failed");
      assert.deepEqual(replied, ["next"]);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "a turn that Pi never started is queued again and retried after a pause",
  { timeout: 10000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const replied = [];
    let turns = 0;
    const runtime = createGatewayRuntime(
      { home },
      {
        identity,
        client: {},
        logger: { error() {} },
        async turn(_, route, file) {
          if (++turns === 1)
            throw Object.assign(new Error("Pi did not start"), {
              started: false,
            });
          await writeFile(file, route.text);
          return "Fine.";
        },
        async reply(route) {
          replied.push(route.message);
        },
      },
    );
    try {
      runtime.acceptVerified(sms("unstarted"));
      while (!runtime.lastFailure("evt-unstarted"))
        await new Promise((r) => setTimeout(r, 5));
      // Nothing can have run, so the same message is tried again.
      assert.equal(runtime.eventState("evt-unstarted"), "queued");
      assert.equal(turns, 1);
      while (runtime.eventState("evt-unstarted") !== "done")
        await new Promise((r) => setTimeout(r, 25));
      assert.equal(turns, 2);
      assert.deepEqual(replied, ["unstarted"]);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "a turn interrupted by shutdown is uncertain after restart, not replayed",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const config = { home, baseUrl: "https://example.com" };
    const started = Promise.withResolvers();
    let turns = 0,
      replies = 0;
    const deps = {
      identity,
      client: {},
      async turn(_, _route, _file, signal) {
        turns++;
        started.resolve();
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          }),
        );
      },
      async reply() {
        replies++;
      },
    };
    let runtime = createGatewayRuntime(config, deps);
    try {
      runtime.acceptVerified(sms("1"));
      await started.promise;
      assert.equal(runtime.eventState("evt-1"), "running");
      await runtime.close();
      runtime = createGatewayRuntime(config, deps);
      assert.equal(runtime.eventState("evt-1"), "uncertain");
      assert.equal(runtime.acceptVerified(sms("1")), "duplicate");
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(runtime.eventState("evt-1"), "uncertain");
      assert.equal(turns, 1);
      assert.equal(replies, 0);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "a turn Pi had not taken up when the gateway stopped runs after restart",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const config = { home };
    const waiting = Promise.withResolvers();
    const replied = [];
    let turns = 0;
    const deps = {
      identity,
      client: {},
      logger: { error() {} },
      async turn(_, route, file, signal) {
        if (++turns === 1) {
          waiting.resolve();
          await new Promise((_, reject) =>
            signal.addEventListener(
              "abort",
              () =>
                reject(
                  Object.assign(new Error("Pi did not start"), {
                    started: false,
                  }),
                ),
              { once: true },
            ),
          );
        }
        await writeFile(file, route.text);
        return "Fine.";
      },
      async reply(route) {
        replied.push(route.message);
      },
    };
    let runtime = createGatewayRuntime(config, deps);
    try {
      runtime.acceptVerified(sms("1"));
      await waiting.promise;
      await runtime.close();
      // Nothing ran, so the message is still owed a turn.
      runtime = createGatewayRuntime(config, deps);
      while (runtime.eventState("evt-1") !== "done")
        await new Promise((r) => setTimeout(r, 5));
      assert.equal(turns, 2);
      assert.deepEqual(replied, ["1"]);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "clearing a conversation mid-turn says that the stopped turn's work may remain",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const started = Promise.withResolvers(),
      cleared = Promise.withResolvers();
    const runtime = createGatewayRuntime(
      { home },
      {
        identity,
        client: {},
        async turn(_, _route, _file, signal) {
          started.resolve();
          await new Promise((_, reject) =>
            signal.addEventListener(
              "abort",
              () => reject(new Error("aborted")),
              { once: true },
            ),
          );
        },
        async reply(route, answer) {
          if (route.message === "reset") cleared.resolve(answer);
        },
      },
    );
    try {
      runtime.acceptVerified(sms("working", "Start the long job"));
      await started.promise;
      runtime.acceptVerified(sms("reset", "/new"));
      const answer = await cleared.promise;
      assert.match(answer, /cleared/);
      assert.match(answer, /may remain/);
      assert.equal(runtime.eventState("evt-working"), "uncertain");
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "a turn gets the gateway's identity facts and an approval callback; phone replies are plain text",
  { timeout: 5000 },
  async () => {
    const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
    const sent = Promise.withResolvers(),
      seen = [];
    const runtime = createGatewayRuntime(
      { home },
      {
        identity,
        client: {},
        async turn(config, route, file, signal, askPermission) {
          seen.push({
            identityId: config.identityId,
            smsNumber: config.smsNumber,
            lookupIdentity: "lookupIdentity" in config,
            signal: signal instanceof AbortSignal,
            askPermission: typeof askPermission,
            state: runtime.eventState("evt-" + route.message),
          });
          await writeFile(file, route.text);
          return "**Done**. See `notes.md`:\n* one\n* two";
        },
        async reply(_, answer) {
          sent.resolve(answer);
        },
      },
    );
    try {
      runtime.acceptVerified(sms("1"));
      const answer = await sent.promise;
      assert.match(answer, /^Done\. See notes\.md:/);
      assert.doesNotMatch(answer, /[*`]/);
      assert.deepEqual(seen, [
        {
          identityId: identity.id,
          smsNumber: identity.phoneNumber.number,
          lookupIdentity: false,
          signal: true,
          askPermission: "function",
          state: "running",
        },
      ]);
    } finally {
      await runtime.close();
      await rm(home, { recursive: true, force: true });
    }
  },
);


conversationTest("queued input reauthorizes fresh context after a restart", { timeout: 5000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
  const config = { home, localDelivery: true };
  const previous = process.env.INKBOX_HOSTED_ACTIVATION_ID;
  process.env.INKBOX_HOSTED_ACTIVATION_ID = "active";
  const replies = [];
  const event = sms("1");
  const reads = [];
  const deps = {
    identity: {
      ...identity,
      async refreshHostedConversation(ref) {
        reads.push(ref);
        const fresh = structuredClone(event);
        fresh.hosted_delivery.conversation.facts = ["recovered"];
        return fresh;
      },
    },
    client: {},
    async turn(_, route, file, signal, permissions, options) {
      const background = await options.refreshBackground();
      assert.match(background, /recovered/);
      assert.doesNotMatch(background, /temporary/);
      await writeFile(file, route.text);
      return "Fine.";
    },
    async reply(route) { replies.push(route.message); },
  };
  let runtime = createGatewayRuntime(config, deps, { paused: true });
  try {
    event.hosted_delivery = {
      version: 1, activation_id: "active", event_id: event.id, starts_agent: true,
      conversation: {
        version: 1, mode: "persistent", activation_id: "active", organization_id: "organization",
        identity_id: identity.id, execution_id: "execution", scope_revision: "revision",
        channel: "sms", conversation_id: "thread-a", trigger_id: event.id, live_ids: ["1"],
        history: [], facts: ["temporary"], memories: [], recent: [], truncated: false,
      },
    };
    assert.equal(await runtime.dispatchConversation(event), "pending");
    await runtime.close();
    runtime = createGatewayRuntime(config, deps);
    while (runtime.eventState(event.id) !== "done")
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(replies, ["1"]);
    assert.deepEqual(reads, Array(2).fill({ activationId: "active", eventId: event.id }));
  } finally {
    await runtime.close();
    if (previous === undefined) delete process.env.INKBOX_HOSTED_ACTIVATION_ID;
    else process.env.INKBOX_HOSTED_ACTIVATION_ID = previous;
    await rm(home, { recursive: true, force: true });
  }
});

conversationTest("a queued conversation outlasts the ordinary retry budget and settles with current authority", { timeout: 6000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
  const previous = process.env.INKBOX_HOSTED_ACTIVATION_ID;
  process.env.INKBOX_HOSTED_ACTIVATION_ID = "active";
  const now = Date.now;
  let clock = now();
  Date.now = () => clock;
  const replies = [], turns = [], diagnostics = [];
  let event, reads = 0;
  const runtime = createGatewayRuntime({ home, localDelivery: true }, {
    identity: {
      ...identity,
      async refreshHostedConversation() {
        reads++;
        if (event.id === "evt-1" && reads > 5) return event;
        throw Object.assign(new Error("private data"), {
          statusCode: event.id === "evt-3" ? 410 : reads === 1 ? 404 : 503,
        });
      },
    },
    client: {},
    logger: { error: (...args) => diagnostics.push(args) },
    async turn(_, route, file) {
      turns.push(route.message);
      await writeFile(file, route.text);
      return "Fine.";
    },
    async reply(route) { replies.push(route.message); },
  });
  async function admit(id) {
    event = sms(id);
    event.hosted_delivery = {
      version: 1, activation_id: "active", event_id: event.id, starts_agent: true,
      conversation: {
        version: 1, mode: "persistent", activation_id: "active", organization_id: "organization",
        identity_id: identity.id, execution_id: "execution", scope_revision: "revision",
        channel: "sms", conversation_id: "thread-a", trigger_id: event.id, live_ids: [id],
        history: [], facts: [], memories: [], recent: [], truncated: false,
      },
    };
    assert.equal(await runtime.dispatchConversation(event), "pending");
  }
  async function waitFor(check) {
    while (!check()) await new Promise(resolve => setTimeout(resolve, 5));
  }
  try {
    await admit("1");
    for (let attempt = 1; attempt <= 5; attempt++) {
      await waitFor(() => diagnostics.length >= attempt);
      assert.equal(runtime.outcome(event.id), "pending");
      assert.deepEqual(turns, []);
      clock += 301_000;
      runtime.start();
    }
    await waitFor(() => runtime.outcome(event.id) === "completed");
    await admit("2");
    await waitFor(() => diagnostics.length === 6);
    clock += 3_600_000;
    runtime.start();
    const failed = { state: "failed", code: "native_dispatch_failed" };
    await waitFor(() => runtime.eventState(event.id) === "failed");
    assert.deepEqual(runtime.outcome(event.id), failed);
    await admit("3");
    await waitFor(() => runtime.eventState(event.id) === "failed");
    assert.deepEqual(runtime.outcome(event.id), failed);
    assert.deepEqual(turns, ["1"]);
    assert.deepEqual(replies, ["1"]);
    assert.match(JSON.stringify(diagnostics), /conversation-unsupported/);
    assert.match(JSON.stringify(diagnostics), /conversation-transient/);
    assert.match(JSON.stringify(diagnostics), /conversation-revoked/);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private data/);
  } finally {
    Date.now = now;
    await runtime.close();
    if (previous === undefined) delete process.env.INKBOX_HOSTED_ACTIVATION_ID;
    else process.env.INKBOX_HOSTED_ACTIVATION_ID = previous;
    await rm(home, { recursive: true, force: true });
  }
});

function hostedEvent(event, agent, channel, source, scope = "initial") {
  event.hosted_delivery = {
    version: 1, activation_id: "active", event_id: event.id, starts_agent: true,
    conversation: {
      version: 1, mode: "persistent", activation_id: "active", organization_id: "organization",
      identity_id: agent.id, execution_id: "execution", scope_revision: scope,
      channel, conversation_id: event.data.task_id ?? event.data.conversation_id,
      trigger_id: event.id, live_ids: [source], history: [], facts: [], memories: [], recent: [], truncated: false,
    },
  };
  return event;
}

async function withHostedGateway(t, fixture) {
  const home = await mkdtemp(join(tmpdir(), "inkbox-pi-"));
  const previous = process.env.INKBOX_HOSTED_ACTIVATION_ID;
  process.env.INKBOX_HOSTED_ACTIVATION_ID = "active";
  const turns = [];
  const runtime = createGatewayRuntime({ home, localDelivery: true, slackEnabled: true }, {
    ...fixture,
    logger: { error() {} },
    async turn(_, route, file) {
      turns.push({ route, prior: await readFile(file, "utf8").catch(() => "") });
      await writeFile(file, route.text);
      return "Fine.";
    },
  });
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.INKBOX_HOSTED_ACTIVATION_ID;
    else process.env.INKBOX_HOSTED_ACTIVATION_ID = previous;
    await rm(home, { recursive: true, force: true });
  });
  return { runtime, turns };
}

async function until(check) {
  while (!check()) await new Promise((resolve) => setTimeout(resolve, 5));
}

conversationTest("Slack engagement survives hydration and scope changes without sharing transcripts", { timeout: 8000 }, async (t) => {
  const { slackFixture } = await import("./fixtures/peers.js");
  const fixture = slackFixture();
  const { runtime, turns } = await withHostedGateway(t, fixture);
  const root = fixture.event("root", "owners-chat", "first", null, { message_kinds: ["mention"] });
  root.event_type = "slack.mention_received";
  assert.equal(runtime.dispatch(root), "pending");
  await until(() => runtime.outcome(root.id) === "completed");
  for (const id of ["hydrated", "changed", "other"]) {
    const event = fixture.event(id, id === "other" ? "other-chat" : "owners-chat", id, "root", {
      message_kinds: ["thread_reply"],
    });
    hostedEvent(event, fixture.identity, "slack", event.data.message_id, id);
    fixture.identity.refreshHostedConversation = async () => structuredClone(event);
    assert.equal(await runtime.dispatchConversation(event), id === "other" ? "completed" : "pending");
    await until(() => runtime.outcome(id) === "completed");
  }
  assert.deepEqual(turns.map(({ prior }) => prior), ["", "", ""]);
  assert.deepEqual(turns.slice(1).map(({ route }) => route.historySource), ["archived-hydrated", "archived-changed"]);
  assert.equal(fixture.replies.length, 3);
});

conversationTest("expired task refresh fails only the current caller turn and releases the lane", { timeout: 8000 }, async (t) => {
  const { a2aFixture } = await import("./fixtures/peers.js");
  const fixture = a2aFixture();
  const { runtime, turns } = await withHostedGateway(t, fixture);
  const now = Date.now;
  let clock = now();
  Date.now = () => clock;
  t.after(() => { Date.now = now; });
  const states = [];
  const { a2aTask, a2aReply } = fixture.identity;
  fixture.identity.a2aTask = async (...args) => {
    states.push(["lookup", runtime.eventState("old")]);
    return a2aTask(...args);
  };
  fixture.identity.a2aReply = async (...args) => {
    states.push(["submit", runtime.eventState("old")]);
    return a2aReply(...args);
  };
  let reads = 0;
  function message(id) {
    const event = fixture.event(id, "task", id);
    event.data.caller.organization_id = "caller-org";
    event.data.sender = event.data.caller;
    event.data.state = "working";
    return hostedEvent(event, fixture.identity, "a2a", "row-" + id);
  }
  fixture.identity.refreshHostedConversation = async () => {
    reads++;
    throw Object.assign(new Error("expired"), { statusCode: 404 });
  };
  await runtime.dispatchConversation(message("old"));
  await until(() => reads === 1);
  clock += 3_601_000;
  runtime.start();
  await until(() => fixture.replies.length === 1);
  assert.equal(fixture.replies[0].intent, "fail");
  assert.equal(fixture.replies[0].expectedCallerMessageId, "old");
  assert.deepEqual(states.slice(-2), [["lookup", "reply"], ["submit", "sending"]]);
  assert.equal(turns.length, 0);
  const next = message("new");
  fixture.identity.refreshHostedConversation = async () => next;
  await runtime.dispatchConversation(next);
  await until(() => fixture.replies.length === 2);
  assert.equal(turns[0].route.historySource, "row-new");
  assert.equal(fixture.replies[1].intent, "complete");
});

test("a superseded task cannot send a delayed refresh failure", async () => {
  const { a2aFixture } = await import("./fixtures/peers.js");
  const fixture = a2aFixture();
  const route = parseRoute(fixture.event("old", "task", "first"), fixture.identity);
  fixture.event("new", "task", "second");
  fixture.identity.refreshHostedConversation = async () => {};
  const failure = JSON.stringify({ intent: "fail", text: "Unable to continue" });
  assert.deepEqual(
    await sendReply({ ...route, guardFailure: true }, failure, "request", fixture.client, fixture.identity),
    { skipped: true },
  );
  assert.deepEqual(fixture.replies, []);
});
