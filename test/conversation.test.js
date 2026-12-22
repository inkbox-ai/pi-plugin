import { conversationTest } from "./fixtures/conversation.js";
import test from "node:test";
import { runIsolated } from "../gateway/conversation.js";
import assert from "node:assert/strict";

const binding = {
  activation_id: "active",
  execution_id: "run",
  identity_id: "agent",
  organization_id: "org",
  scope_revision: "one",
};
const catalog = [
  "task_read",
  "task_reply",
  "reply",
  "private_reply",
  "schedule",
  "history",
  "inkbox_a2a_call",
  "inkbox_a2a_reply",
  "mcp",
  "recent_executions",
  "mcp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_bbbbbbbbbbbbbbbb",
];
function fixture() {
  const message = {
    id: "prior",
    revision: "rev",
    speaker: "Alex",
    at: "2026-01-01T00:00:00Z",
    text: "old",
    direction: "outbound",
  };
  return {
    id: "event",
    event_type: "imessage.received",
    data: {
      message: { id: "live", conversation_id: "thread", direction: "inbound", content: "hello" },
    },
    hosted_delivery: {
      version: 1,
      activation_id: "active",
      event_id: "event",
      starts_agent: true,
      conversation: {
        ...binding,
        version: 1,
        mode: "ephemeral",
        channel: "imessage",
        conversation_id: "thread",
        trigger_id: "event",
        live_ids: ["live", "fragment"],
        history: [
          message,
          { ...message, id: "fragment", text: "skip" },
          { ...message, id: "live", text: "skip" },
        ],
        truncated: false,
        facts: ["temporary"],
        memories: [],
        recent: [],
      },
    },
  };
}

test("only matching hosted scope may start a turn", async () => {
  let called = false;
  const fail = async () => {
    called = true;
  };
  for (const key of Object.keys(binding)) {
    await assert.rejects(
      runIsolated(fixture(), { ...binding, [key]: "other", broker: fail, run_turn: fail }),
    );
  }
  for (const patch of [
    { id: "swapped" },
    { event_type: "a2a.sent_task.updated" },
    { event_type: "chat" },
  ]) {
    await assert.rejects(
      runIsolated({ ...fixture(), ...patch }, { ...binding, broker: fail, run_turn: fail }),
    );
  }
  const quiet = fixture();
  quiet.hosted_delivery.starts_agent = false;
  await assert.rejects(runIsolated(quiet, { ...binding, broker: fail, run_turn: fail }));
  assert.equal(called, false);
});

for (const [event_type, channel] of [
  ["imessage.delivered", "imessage"],
  ["imessage.delivery_failed", "imessage"],
  ["imessage.reaction_received", "imessage"],
  ["message.bounced", "email"],
  ["message.failed", "email"],
  ["text.delivery_failed", "sms"],
  ["slack.message_send_failed", "slack"],
  ["whatsapp.delivery_failed", "whatsapp"],
]) {
  conversationTest(`isolated ${event_type} is bound to the original message`, async () => {
    const envelope = fixture();
    const feedback = { message_id: "live", conversation_id: "thread" };
    if (event_type === "imessage.reaction_received") {
      Object.assign(feedback, { reaction_id: "reaction", reactor: "Alex", reaction: "like" });
    }
    Object.assign(envelope, { event_type, data: { feedback } });
    Object.assign(envelope.hosted_delivery.conversation, { channel, live_ids: ["live"] });
    let catalogs = 0;
    let turns = 0;
    const options = {
      ...binding,
      async broker() {
        catalogs++;
        return { tools: [{ name: "history" }, { name: "task_reply" }] };
      },
      async run_turn(request) {
        turns++;
        assert.deepEqual(request.live, { id: envelope.id, event_type, data: envelope.data });
        assert.deepEqual(request.tools, ["history"]);
      },
    };
    await runIsolated(envelope, options);
    for (const patch of [
      { live_ids: ["other"] },
      { conversation_id: "other" },
      { channel: "call" },
      { mode: "persistent" },
      { scope_revision: "other" },
    ]) {
      const mismatched = structuredClone(envelope);
      Object.assign(mismatched.hosted_delivery.conversation, patch);
      await assert.rejects(runIsolated(mismatched, options));
    }
    assert.equal(catalogs, 1);
    assert.equal(turns, 1);
  });
}

conversationTest(
  "one live input, read-only history, selected tools",
  async () => {
    const ids = new Set();
    let turns = 0;
    let after;
    await runIsolated(fixture(), {
      ...binding,
      async broker(id, operation, args) {
        assert.match(id, /^[a-f0-9-]{36}$/);
        assert(!ids.has(id));
        ids.add(id);
        if (operation === "mcp" && !args.name) return { tools: catalog.map((name) => ({ name })) };
        return operation;
      },
      async run_turn(request, invoke) {
        turns++;
        assert.match(request.context, /Alex.*old/);
        assert.match(request.context, /temporary/);
        assert.doesNotMatch(request.context, /skip/);
        assert.deepEqual(request.live, {
          id: "event",
          event_type: "imessage.received",
          data: fixture().data,
        });
        assert.deepEqual(request.tools, [
          "reply",
          "private_reply",
          "history",
          catalog.at(-1),
        ]);
        await assert.rejects(invoke("bad", "inkbox_a2a_reply", {}));
        await assert.rejects(invoke("bad", "mcp", { name: "task_reply" }));
        await assert.rejects(
          invoke("bad", "private_reply", {
            source_message_id: "prior",
            text: "hello",
            channel: "sms",
          }),
        );
        await assert.rejects(invoke("bad", "schedule", {}));
        assert.equal(await invoke("other", catalog.at(-1), {}), "mcp");
        await assert.rejects(invoke("other", catalog.at(-1), {}));
        after = () => invoke("late", catalog.at(-1), {});
      },
    });
    assert.equal(turns, 1);
    assert.equal(ids.size, 2);
    await assert.rejects(after());
  },
);

function taskFixture() {
  const event = fixture();
  event.event_type = "a2a.task.message";
  Object.assign(event.hosted_delivery.conversation, {
    channel: "a2a",
    conversation_id: "task",
    live_ids: ["retained"],
  });
  Object.assign(event.data, {
    task_id: "task",
    message_id: "external",
    state: "submitted",
    sender: { identity_id: "caller", organization_id: "caller-org" },
    context_id: "context",
    caller: { identity_id: "caller", organization_id: "caller-org" },
  });
  return event;
}

conversationTest("incoming tasks allow only triggering task reads and worker replies", async () => {
  const event = taskFixture();
  await runIsolated(event, {
    ...binding,
    async broker(_id, operation) {
      return operation === "mcp" ? { tools: catalog.map((name) => ({ name })) } : operation;
    },
    async run_turn(request, invoke) {
      assert.deepEqual(request.tools, ["task_read", "task_reply"]);
      const args = { task_id: "task", state: "working", text: "Checking" };
      await assert.rejects(invoke("x", "task_reply", { ...args, task_id: "sibling" }));
      await assert.rejects(invoke("x", "task_read", { task_id: "sibling" }));
      assert.deepEqual(await invoke("state", "task_reply", { ...args, state: "caller" }),
        { error: "invalid_arguments", reason: "literal_error", field: "state" });
      await assert.rejects(invoke("x", "schedule", {}));
      assert.equal(await invoke("a", "task_reply", args), "task_reply");
    },
  });
});

conversationTest(
  "scheduled prompts stay with the owner",
  async () => {
    const event = fixture();
    const data = {
      schedule_id: "job",
      occurrence_id: "run",
      name: "Reminder",
      prompt: "Check",
      intended_due_at: "2026-01-01T00:00:00Z",
    };
    Object.assign(event, { event_type: "schedule.fired", data });
    Object.assign(event.hosted_delivery.conversation, {
      channel: "schedule",
      conversation_id: "job",
      live_ids: ["event"],
      history: [],
      facts: [],
    });
    let calls = 0;
    await assert.rejects(
      runIsolated(event, {
        ...binding,
        async broker() {
          calls++;
        },
        async run_turn() {
          calls++;
        },
      }),
    );
    assert.equal(calls, 0);
  },
);

conversationTest(
  "execution keys change with authorization and a small budget cannot replay history",
  async () => {
    const keys = new Set();
    for (const scope_revision of ["one", "two"]) {
      const event = fixture();
      event.hosted_delivery.conversation.scope_revision = scope_revision;
      await runIsolated(event, {
        ...binding,
        budget: 2,
        scope_revision,
        async broker() {
          return { tools: [] };
        },
        async run_turn(request) {
          keys.add(request.session_key);
          assert.doesNotMatch(request.context, /Alex|skip/);
          assert.deepEqual(request.tools, []);
        },
      });
    }
    assert.equal(keys.size, 2);
  },
);

conversationTest(
  "Inbound webhooks stay with the owner",
  async () => {
    const event = fixture();
    const data = {
      source: { id: "inbsrc_webhook" },
      handler: { type: "agent" },
      request: { body: "hello" },
      delivery_id: "run",
    };
    Object.assign(event, { event_type: "inbound.received", data });
    Object.assign(event.hosted_delivery.conversation, {
      channel: "inbound",
      conversation_id: "webhook",
      live_ids: ["event"],
      history: [],
      facts: [],
    });
    let count = 0;
    const host = {
      ...binding,
      async broker() {
        count++;
        return { tools: [{ name: "task_read" }] };
      },
      async run_turn() {
        count++;
      },
    };
    await assert.rejects(runIsolated(event, host));
    assert.equal(count, 0);
  },
);

conversationTest("a worker may only answer the caller on an active incoming task", async () => {
  const event = fixture();
  const caller = { identity_id: "peer", organization_id: "other" };
  const data = {
    caller,
    sender: caller,
    task_id: "task",
    context_id: "context",
    state: "submitted",
    message_id: "external",
  };
  Object.assign(event, { event_type: "a2a.task.created", data });
  Object.assign(event.hosted_delivery.conversation, {
    channel: "a2a",
    conversation_id: "task",
    live_ids: ["source"],
  });
  let turns = 0;
  for (const patch of [
    { sender: { ...caller, identity_id: "agent" } },
    { task_id: "wrong" },
    { state: "completed" },
  ])
    await assert.rejects(
      runIsolated(
        { ...event, data: { ...data, ...patch } },
        {
          ...binding,
          async broker() {
            turns++;
          },
          async run_turn() {
            turns++;
          },
        },
      ),
    );
  assert.equal(turns, 0);
  await runIsolated(event, {
    ...binding,
    async broker() {
      return { tools: [{ name: "task_reply" }] };
    },
    async run_turn(_request, invoke) {
      const args = { task_id: "task", state: "input_required", text: "Which date?" };
      await invoke("one", "task_reply", args);
      await assert.rejects(invoke("two", "task_reply", args));
    },
  });
});

conversationTest(
  "history search, attachments and replies require an exact offered tool",
  async () => {
    const seen = [];
    await runIsolated(fixture(), {
      ...binding,
      async broker(_id, name, args) {
        if (name === "mcp")
          return { tools: ["history", "reply", "attachment"].map((name) => ({ name })) };
        seen.push(name);
        return args;
      },
      async run_turn(_request, invoke) {
        const search = { channel: "email", query: "status", limit: 3 };
        assert.deepEqual(await invoke("first", "history", search), search);
        await invoke("groups", "history", { channel: "imessage", list_groups: true });
        await invoke("file", "attachment", {
          channel: "email",
          conversation_id: "message-thread",
          message_id: "prior",
        });
        const reply = { channel: "imessage", conversation_id: "thread", text: "ok" };
        await assert.rejects(invoke("bad", "reply", { ...reply, destination: "new" }));
        await assert.rejects(invoke("bad", "reply", { ...reply, cc: ["extra"] }));
        await assert.rejects(
          invoke("bad", "private_reply", {
            source_message_id: "live",
            channel: "email",
            text: "hello",
          }),
        );
        await invoke("answer", "reply", reply);
      },
    });
    assert.deepEqual(seen, ["history", "history", "attachment", "reply"]);
  },
);

conversationTest("only the broker resolves an omitted non-call destination", async () => {
  const seen = [];
  const ambiguous = { error: "invalid_arguments", reason: "missing", field: "destination" };
  const direct = { channel: "imessage", text: "ok" };
  const explicit = { ...direct, destination: "+12025550123" };
  await runIsolated(fixture(), {
    ...binding,
    async broker(_id, name, args) {
      if (name === "mcp") return { tools: [{ name: "reply" }] };
      seen.push(args);
      return seen.length === 2 ? ambiguous : { status: "sent" };
    },
    async run_turn(_request, invoke) {
      assert.deepEqual(await invoke("one", "reply", direct), { status: "sent" });
      assert.deepEqual(await invoke("two", "reply", direct), ambiguous);
      await assert.rejects(invoke("two", "reply", explicit));
      assert.deepEqual(await invoke("three", "reply", explicit), { status: "sent" });
    },
  });
  assert.deepEqual(seen, [direct, direct, explicit]);
});

conversationTest("calls require the matching reply tool to offer the channel", async () => {
  for (const offered of ["none", "reply", "private_reply"]) {
    const seen = [];
    await runIsolated(fixture(), {
      ...binding,
      async broker(_id, name, args) {
        if (name === "mcp")
          return {
            tools: ["reply", "private_reply"].map((tool) => ({
              name: tool,
              inputSchema: {
                properties: { channel: { enum: tool === offered ? ["call", "sms"] : ["sms"] } },
              },
            })),
          };
        seen.push(name);
        return args;
      },
      async run_turn(_request, invoke) {
        const direct = { channel: "call", destination: "example", text: "Check in" };
        const privateReply = { channel: "call", source_message_id: "live", text: "Check in" };
        await assert.rejects(invoke("bad", "reply", { channel: "call", text: "hi" }));
        await assert.rejects(invoke("bad", "reply", { ...direct, subject: "extra" }));
        await assert.rejects(
          invoke("bad", "reply", { channel: "call", conversation_id: "room", text: "hi" }),
        );
        await assert.rejects(
          invoke("bad", "private_reply", { ...privateReply, destination: "extra" }),
        );
        await assert.rejects(
          invoke("bad", "private_reply", { ...privateReply, source_message_id: "prior" }),
        );
        if (offered === "reply") await invoke("one", "reply", direct);
        else await assert.rejects(invoke("one", "reply", direct));
        if (offered === "private_reply") await invoke("two", "private_reply", privateReply);
        else await assert.rejects(invoke("two", "private_reply", privateReply));
      },
    });
    assert.deepEqual(seen, offered === "none" ? [] : [offered]);
  }
});

conversationTest("task pages and corrected replies keep the original task binding", async () => {
  const cursor = "task:4:100";
  const invalid = { error: "invalid_arguments", reason: "string_too_long", field: "text" };
  const busy = { error: "temporarily_unavailable", retryable: true };
  const results = [invalid, busy, { status: "sent" }];
  const calls = [];
  await runIsolated(taskFixture(), {
    ...binding,
    async broker(id, name, args) {
      if (name === "mcp") return { tools: [{ name: "task_read" }, { name: "task_reply" }] };
      calls.push({ id, name, args });
      if (name === "task_read") return args.cursor ? { text: "earlier" } : { next_cursor: cursor };
      return results.shift();
    },
    async run_turn(_, invoke) {
      const target = { task_id: "task" };
      await assert.rejects(invoke("other", "task_read", { task_id: "other", cursor: null }));
      for (const [reason, cursor] of [
        ["string_type", null], ["string_too_short", ""],
        ["string_pattern_mismatch", " "], ["string_too_long", "x".repeat(129)],
      ]) {
        const id = "cursor-" + reason;
        assert.deepEqual(await invoke(id, "task_read", { ...target, cursor }),
          { error: "invalid_arguments", reason, field: "cursor" });
        await assert.rejects(invoke(id, "task_read", target));
      }
      const first = await invoke("first", "task_read", target);
      assert.deepEqual(await invoke("older", "task_read", { ...target, cursor: first.next_cursor }),
        { text: "earlier" });
      const reply = { ...target, state: "completed", text: "Done" };
      for (const [reason, patch] of [
        ["missing", {}], ["string_type", { text: null }], ["string_too_short", { text: "" }],
        ["string_pattern_mismatch", { text: " " }],
      ]) {
        assert.deepEqual(await invoke(reason, "task_reply", { ...target, state: "completed", ...patch }),
          { error: "invalid_arguments", reason, field: "text" });
        await assert.rejects(invoke(reason, "task_reply", reply));
      }
      const sent = invoke("long", "task_reply", { ...reply, text: "x".repeat(8001) });
      await assert.rejects(invoke("concurrent", "task_reply", reply));
      assert.deepEqual(await sent, invalid);
      await assert.rejects(invoke("long", "task_reply", reply));
      assert.deepEqual(await invoke("shorter", "task_reply", reply), busy);
      assert.deepEqual(await invoke("retry", "task_reply", reply), { status: "sent" });
      await assert.rejects(invoke("late", "task_reply", reply));
    },
  });
  assert.equal(calls.length, 5);
  assert.equal(new Set(calls.map(({ id }) => id)).size, 5);
  assert.deepEqual(calls[1].args, { task_id: "task", cursor });
});

conversationTest("ambiguous broker outcomes keep the final reply reserved", async () => {
  for (const result of [
    { error: "invalid_arguments" },
    { error: "invalid_arguments", reason: "missing", status: "sent" },
    { error: "temporarily_unavailable", retryable: false },
    { error: "temporarily_unavailable", retryable: true, receipt: "unknown" },
    null,
  ]) {
    await runIsolated(taskFixture(), {
      ...binding,
      async broker(_, name) {
        if (name === "mcp") return { tools: [{ name: "task_reply" }] };
        if (!result) throw new Error("disconnected");
        return result;
      },
      async run_turn(_, invoke) {
        const reply = { task_id: "task", state: "failed", text: "Unable to continue" };
        if (result) await invoke("first", "task_reply", reply);
        else await assert.rejects(invoke("first", "task_reply", reply), /disconnected/);
        await assert.rejects(invoke("second", "task_reply", reply));
      },
    });
  }
});
