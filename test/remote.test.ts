import test from "node:test";
import assert from "node:assert/strict";
import { remoteTools } from "../extension/tools/remote.ts";

const readOnly = new Set([
  "inkbox_contacts_list",
  "inkbox_schedules_list",
  "inkbox_connected_tools",
  "inkbox_conversations_list",
  "inkbox_conversation_get",
  "inkbox_contact_correspondence_list",
]);
const catalogNames = [
  ...readOnly,
  "inkbox_contact_create",
  "inkbox_schedule_create",
  "inkbox_connected_call",
  "inkbox_text_send",
  "inkbox_email_send",
  "inkbox_note_delete",
];

function fixture(
  t: any,
  {
    selection = { enable: [] as string[], disable: [] as string[] },
    outbound = { approval: "ask", allowedRecipients: [] as string[] },
    remoteToolsExclude = [] as string[],
    answer = true,
    catalog = catalogNames,
    slackEnabled = true,
  } = {},
) {
  return (async () => {
    const { RemoteMcp } = await import("@inkbox/sdk/remote-mcp");
    t.mock.method(RemoteMcp.prototype, "refresh", async () =>
      catalog.map((name) => ({
        name,
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: readOnly.has(name) },
      })),
    );
    const execute = t.mock.method(RemoteMcp.prototype, "call", async () => ({
      content: [{ type: "text", text: "ok" }],
    }));
    const deps = {
      config: { home: ".", outbound, remoteToolsExclude, slackEnabled },
      runtime: {
        getClient: async () => ({
          _baseUrl: "https://example.com",
          _apiKey: "fixture",
          whoami: async () => ({ authSubtype: "api_key.agent_scoped.claimed" }),
        }),
        getIdentity: async () => ({ id: "identity" }),
      },
    } as any;
    const local = [
      "inkbox_list_contacts",
      "inkbox_create_contact",
      "inkbox_send_sms",
      "inkbox_send_email",
      "inkbox_delete_note",
      "inkbox_send_imessage",
      "inkbox_send_whatsapp",
    ]
      .map((name) => ({ name, group: "fixture", defaultEnabled: true }))
      .concat(
        {
          name: "inkbox_mark_emails_read",
          group: "email",
          defaultEnabled: false,
        },
        {
          name: "inkbox_mark_text_conversation_read",
          group: "sms",
          defaultEnabled: false,
        },
      ) as any;
    const registered = remoteTools(deps, local, selection);
    const find = (name: string) =>
      registered.find((tool) => tool.name === name)!.definition;
    const asked: any[][] = [];
    const ctx = {
      callId: "call",
      sessionID: "session",
      confirm: async (...args: any[]) => {
        asked.push(args);
        return answer;
      },
    } as any;
    return {
      execute,
      asked,
      listed: async () =>
        JSON.parse(
          (await find("inkbox_remote_tools").execute({}, ctx)) as string,
        ).map((tool: any) => tool.name),
      call: (name: string, args: Record<string, unknown> = {}) =>
        find("inkbox_remote_call").execute({ name, arguments: args }, ctx),
    };
  })();
}

test("every catalog operation is reachable, including ones with no local tool", async (t) => {
  const remote = await fixture(t);
  assert.deepEqual(await remote.listed(), catalogNames);
  await remote.call("inkbox_schedule_create", { prompt: "Check in" });
  await remote.call("inkbox_connected_call", { tool: "search" });
  assert.equal(remote.execute.mock.callCount(), 2);
  assert.deepEqual(
    remote.asked.map(([title, , patterns]) => [title, patterns]),
    [
      ["inkbox_remote_call", ["inkbox_schedule_create"]],
      ["inkbox_remote_call", ["inkbox_connected_call"]],
    ],
  );
});

test("a disabled local tool closes its remote operation, and disable names remote operations too", async (t) => {
  const remote = await fixture(t, {
    selection: {
      enable: [],
      disable: ["inkbox_list_contacts", "inkbox_schedule_create"],
    },
  });
  const listed = await remote.listed();
  for (const name of ["inkbox_contacts_list", "inkbox_schedule_create"]) {
    assert.ok(!listed.includes(name), name);
    await assert.rejects(remote.call(name), /not enabled/);
  }
  assert.equal(remote.execute.mock.callCount(), 0);
});

test("a remote operation whose local tool is absent stays closed", async (t) => {
  const remote = await fixture(t);
  // inkbox_call_place maps to inkbox_place_call, which this fixture lacks.
  await assert.rejects(remote.call("inkbox_call_place"), /not enabled/);
});

const grouped = [
  "inkbox_slack_message_delete",
  "inkbox_email_attachment_get",
  "inkbox_contact_rules_list",
  "inkbox_schedule_create",
  "inkbox_email_flags_update",
  "inkbox_conversation_mark_read",
];

test("a remote-only operation follows its local group", async (t) => {
  const remote = await fixture(t, {
    selection: { enable: [], disable: ["slack"] },
    catalog: grouped,
  });
  assert.deepEqual(await remote.listed(), [
    "inkbox_email_attachment_get",
    "inkbox_contact_rules_list",
    "inkbox_schedule_create",
  ]);
  await assert.rejects(
    remote.call("inkbox_slack_message_delete"),
    /not enabled/,
  );
  assert.equal(remote.execute.mock.callCount(), 0);
  const off = await fixture(t, { slackEnabled: false, catalog: grouped });
  assert.ok(!(await off.listed()).includes("inkbox_slack_message_delete"));
});

test("with all disabled, remote-only operations open only in enabled groups", async (t) => {
  const remote = await fixture(t, {
    selection: { enable: ["remote", "email"], disable: ["all"] },
    catalog: grouped,
  });
  assert.deepEqual(await remote.listed(), [
    "inkbox_email_attachment_get",
    "inkbox_schedule_create",
    "inkbox_email_flags_update",
  ]);
});

test("marking messages read stays off remotely until its local tool is enabled", async (t) => {
  const marks = ["inkbox_email_flags_update", "inkbox_conversation_mark_read"];
  const closed = await fixture(t, { catalog: grouped });
  assert.ok(
    !(await closed.listed()).some((name: string) => marks.includes(name)),
  );
  await assert.rejects(closed.call("inkbox_email_flags_update"), /not enabled/);
  const opened = await fixture(t, {
    selection: {
      enable: ["inkbox_mark_emails_read", "inkbox_mark_text_conversation_read"],
      disable: [],
    },
    catalog: grouped,
  });
  const listed = await opened.listed();
  assert.ok(marks.every((name) => listed.includes(name)));
});

test("INKBOX_REMOTE_TOOLS_EXCLUDE removes operations from the catalog and refuses them", async (t) => {
  const remote = await fixture(t, {
    remoteToolsExclude: ["inkbox_schedule_create", "inkbox_schedules_list"],
  });
  const listed = await remote.listed();
  assert.ok(!listed.includes("inkbox_schedule_create"));
  assert.ok(!listed.includes("inkbox_schedules_list"));
  await assert.rejects(remote.call("inkbox_schedules_list"), /not enabled/);
  await assert.rejects(remote.call("inkbox_schedule_create"), /not enabled/);
  assert.equal(remote.execute.mock.callCount(), 0);
});

test("a read-only catalog operation runs without asking under ask", async (t) => {
  const remote = await fixture(t);
  await remote.call("inkbox_schedules_list");
  await remote.call("inkbox_contacts_list");
  assert.equal(remote.execute.mock.callCount(), 2);
  assert.deepEqual(remote.asked, []);
});

test("a declined write is not run, and the question names the operation", async (t) => {
  const remote = await fixture(t, { answer: false });
  await assert.rejects(
    remote.call("inkbox_contact_create", { name: "Alex" }),
    /not approved/,
  );
  assert.equal(remote.execute.mock.callCount(), 0);
  const [[title, message, patterns]] = remote.asked;
  assert.equal(title, "inkbox_remote_call");
  assert.match(message, /inkbox_contact_create/);
  assert.deepEqual(patterns, ["inkbox_contact_create"]);
});

test("remote sends stay inside the outbound recipient allowlist", async (t) => {
  const remote = await fixture(t, {
    outbound: {
      approval: "ask",
      allowedRecipients: ["+12025550101", "Reader@example.com"],
    },
  });
  await assert.rejects(
    remote.call("inkbox_text_send", { to: ["+12025550199"], text: "hi" }),
    /allowlist/,
  );
  await assert.rejects(
    remote.call("inkbox_email_send", {
      subject: "Hi",
      recipients: { to: ["reader@example.com"], bcc: ["other@example.com"] },
    }),
    /allowlist/,
  );
  // A write with no recipients to check cannot pass a configured allowlist.
  await assert.rejects(remote.call("inkbox_schedule_create"), /allowlist/);
  assert.equal(remote.execute.mock.callCount(), 0);
  // Reads are not sends.
  await remote.call("inkbox_schedules_list");
  await remote.call("inkbox_email_send", {
    subject: "Hi",
    recipients: { to: ["reader@example.com"] },
  });
  await remote.call("inkbox_text_send", { to: ["+12025550101"], text: "hi" });
  assert.equal(remote.execute.mock.callCount(), 3);
  assert.deepEqual(
    remote.asked.map(([title, , patterns]) => [title, patterns]),
    [
      ["inkbox_email_send", ["reader@example.com"]],
      ["inkbox_text_send", ["+12025550101"]],
    ],
  );
});

test("a conversation send cannot pass the allowlist, since its recipient is not checked", async (t) => {
  const remote = await fixture(t, {
    outbound: { approval: "ask", allowedRecipients: ["+12025550101"] },
    catalog: ["inkbox_imessage_send", "inkbox_whatsapp_send"],
  });
  const conversation = "00000000-0000-4000-8000-000000000001";
  for (const name of ["inkbox_imessage_send", "inkbox_whatsapp_send"])
    await assert.rejects(
      remote.call(name, {
        conversation_id: conversation,
        recipient: "+12025550101",
        text: "hi",
      }),
      /allowlist/,
      name,
    );
  await assert.rejects(
    remote.call("inkbox_imessage_send", {
      recipient: ["+12025550101", "+12025550199"],
      text: "hi",
    }),
    /allowlist/,
  );
  assert.equal(remote.execute.mock.callCount(), 0);
  await remote.call("inkbox_imessage_send", {
    recipient: "+12025550101",
    text: "hi",
  });
  assert.equal(remote.execute.mock.callCount(), 1);
  assert.deepEqual(remote.asked[0][2], ["+12025550101"]);
});

const conversations = ["inkbox_conversations_list", "inkbox_conversation_get"];

test("conversation reads cover only enabled channels", async (t) => {
  const remote = await fixture(t, {
    selection: { enable: [], disable: ["sms"] },
    catalog: conversations,
  });
  assert.deepEqual(await remote.listed(), conversations);
  await assert.rejects(
    remote.call("inkbox_conversation_get", { channel: "sms", conversation_id: "c" }),
    /channel is not enabled/,
  );
  await assert.rejects(
    remote.call("inkbox_conversations_list", { channel: "sms" }),
    /channel is not enabled/,
  );
  // A merged read would include the disabled channel.
  await assert.rejects(
    remote.call("inkbox_conversations_list", {}),
    /Name only enabled channels/,
  );
  assert.equal(remote.execute.mock.callCount(), 0);
  await remote.call("inkbox_conversations_list", { channel: "email" });
  await remote.call("inkbox_conversation_get", { channel: "imessage", conversation_id: "c" });
  assert.equal(remote.execute.mock.callCount(), 2);
  assert.deepEqual(remote.asked, []);
});

test("Slack conversations stay closed until Slack is enabled", async (t) => {
  const off = await fixture(t, { slackEnabled: false, catalog: conversations });
  await assert.rejects(
    off.call("inkbox_conversation_get", { channel: "slack", conversation_id: "C1" }),
    /channel is not enabled/,
  );
  await assert.rejects(off.call("inkbox_conversations_list", {}), /Name only enabled channels/);
  await off.call("inkbox_conversations_list", { channel: "whatsapp" });
  assert.equal(off.execute.mock.callCount(), 1);
  const on = await fixture(t, { catalog: conversations });
  await on.call("inkbox_conversations_list", {});
  assert.equal(on.execute.mock.callCount(), 1);
});

test("conversation reads are hidden when every channel is disabled", async (t) => {
  const remote = await fixture(t, {
    selection: {
      enable: [],
      disable: ["email", "sms", "imessage", "whatsapp", "slack"],
    },
    catalog: conversations,
  });
  assert.deepEqual(await remote.listed(), []);
  await assert.rejects(
    remote.call("inkbox_conversation_get", { channel: "email", conversation_id: "c" }),
    /not enabled/,
  );
});

const correspondence = "inkbox_contact_correspondence_list";

test("contact correspondence covers only enabled channels", async (t) => {
  const remote = await fixture(t, {
    selection: { enable: [], disable: ["sms", "calls"] },
    catalog: [correspondence],
  });
  assert.deepEqual(await remote.listed(), [correspondence]);
  for (const channels of [["sms"], ["email", "calls"], []])
    await assert.rejects(
      remote.call(correspondence, { contact_id: "c", channels }),
      /channel is not enabled/,
      JSON.stringify(channels),
    );
  // Without a filter it would include the disabled channels.
  await assert.rejects(
    remote.call(correspondence, { contact_id: "c" }),
    /Name only enabled channels/,
  );
  assert.equal(remote.execute.mock.callCount(), 0);
  await remote.call(correspondence, {
    contact_id: "c",
    channels: ["email", "imessage", "whatsapp"],
  });
  assert.equal(remote.execute.mock.callCount(), 1);
  assert.deepEqual(remote.asked, []);
});

test("contact correspondence keeps Slack closed until Slack is enabled", async (t) => {
  const off = await fixture(t, { slackEnabled: false, catalog: [correspondence] });
  await assert.rejects(
    off.call(correspondence, { contact_id: "c", channels: ["slack"] }),
    /channel is not enabled/,
  );
  await assert.rejects(
    off.call(correspondence, { contact_id: "c" }),
    /Name only enabled channels/,
  );
  await off.call(correspondence, { contact_id: "c", channels: ["email"] });
  assert.equal(off.execute.mock.callCount(), 1);
  // WhatsApp is not part of the unfiltered read, so disabling it does not block one.
  const on = await fixture(t, {
    selection: { enable: [], disable: ["whatsapp"] },
    catalog: [correspondence],
  });
  await on.call(correspondence, { contact_id: "c" });
  await assert.rejects(
    on.call(correspondence, { contact_id: "c", channels: ["whatsapp"] }),
    /channel is not enabled/,
  );
  assert.equal(on.execute.mock.callCount(), 1);
});

test("contact correspondence is hidden with every channel or the contacts group disabled", async (t) => {
  const noChannels = await fixture(t, {
    selection: {
      enable: [],
      disable: ["email", "sms", "imessage", "calls", "slack"],
    },
    catalog: [correspondence],
  });
  assert.deepEqual(await noChannels.listed(), []);
  const noContacts = await fixture(t, {
    selection: { enable: [], disable: ["contacts"] },
    catalog: [correspondence],
  });
  assert.deepEqual(await noContacts.listed(), []);
  await assert.rejects(
    noContacts.call(correspondence, { contact_id: "c", channels: ["email"] }),
    /not enabled/,
  );
});

test("only a submitted direct reply reports uncertain delivery", async (t) => {
  const { call, execute } = await fixture(t, { catalog: ["inkbox_email_reply"] });
  const args = { message_id: "parent", approved_recipients: { to: ["me@example.test"] } };
  const error = { content: [], isError: true };
  execute.mock.mockImplementationOnce(async () => error);
  assert.equal(await call("inkbox_email_reply", args), JSON.stringify(error));
  execute.mock.mockImplementationOnce(async (_name: string, _args: unknown, options: any) => {
    options.beforeSubmit();
    throw new Error("timeout");
  });
  const result = await call("inkbox_email_reply", args);
  assert.equal(typeof result.details.directReply.source, "string");
  assert.equal(result.details.directReply.id, undefined);
  assert.doesNotMatch(JSON.stringify(result.details), /parent|me@example/);
  execute.mock.mockImplementationOnce(async (_name: string, _args: unknown, options: any) => options.beforeSubmit());
  await assert.rejects(call("inkbox_email_reply", args), /Do not send/);
});

test("a rejected email can be corrected but an in-progress conflict is uncertain", async (t) => {
  const { call, execute } = await fixture(t, { catalog: ["inkbox_email_reply"] });
  const args = { message_id: "parent", approved_recipients: { to: ["me@example.test"] } };
  for (const text of [
    "Forwarded API request conflicted with current state (upstream_status=409): Reply recipients do not match the selected message.",
    "idempotency_in_progress",
  ]) {
    const error = { content: [{ type: "text", text }], isError: true, _meta: { "inkbox/error": { code: "forwarded_api_409" } } };
    execute.mock.mockImplementationOnce(async (_name: string, _args: unknown, options: any) => {
      options.beforeSubmit();
      return error;
    });
    const result = await call("inkbox_email_reply", args);
    if (text === "idempotency_in_progress") assert.ok(result.details.directReply.source);
    else assert.equal(result.details.directReply.rejected, true);
  }
});

test("overload allows a corrected group reply but a pending send holds alternate UUIDs", async (t) => {
  const { call, execute } = await fixture(t, { catalog: ["inkbox_email_reply"] });
  const parent = "12345678-aaaa-4bbb-bbbb-123456789abc";
  const args = { message_id: parent, reply_all: true };
  const error = { isError: true, content: [], _meta: { "inkbox/error": { code: "temporarily_unavailable" } } };
  execute.mock.mockImplementationOnce(async (_: string, _args: unknown, options: any) => {
    options.beforeSubmit();
    return error;
  });
  assert.equal(await call("inkbox_email_reply", args), JSON.stringify(error));
  execute.mock.mockImplementation(async (_: string, _args: unknown, options: any) => {
    options.beforeSubmit();
    throw new Error("timeout");
  });
  assert.match((await call("inkbox_email_reply", args)).output, /uncertain/);
  await assert.rejects(call("inkbox_email_reply", { message_id: parent.replaceAll("-", "") }), /Do not send/);
});
