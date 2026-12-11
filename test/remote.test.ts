import test from "node:test";
import assert from "node:assert/strict";
import { remoteTools } from "../extension/tools/remote.ts";

const readOnly = new Set([
  "inkbox_contacts_list",
  "inkbox_schedule_list",
  "inkbox_connected_tools",
]);
const catalogNames = [
  ...readOnly,
  "inkbox_contact_create",
  "inkbox_schedule_add",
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
  } = {},
) {
  return (async () => {
    const { RemoteMcp } = await import("@inkbox/sdk/remote-mcp");
    t.mock.method(RemoteMcp.prototype, "refresh", async () =>
      catalogNames.map((name) => ({
        name,
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: readOnly.has(name) },
      })),
    );
    const execute = t.mock.method(RemoteMcp.prototype, "call", async () => ({
      content: [{ type: "text", text: "ok" }],
    }));
    const deps = {
      config: { home: ".", outbound, remoteToolsExclude },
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
    ].map((name) => ({ name, group: "fixture", defaultEnabled: true })) as any;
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
  await remote.call("inkbox_schedule_add", { prompt: "Check in" });
  await remote.call("inkbox_connected_call", { tool: "search" });
  assert.equal(remote.execute.mock.callCount(), 2);
  assert.deepEqual(
    remote.asked.map(([title, , patterns]) => [title, patterns]),
    [
      ["inkbox_remote_call", ["inkbox_schedule_add"]],
      ["inkbox_remote_call", ["inkbox_connected_call"]],
    ],
  );
});

test("a disabled local tool closes its remote operation, and disable names remote operations too", async (t) => {
  const remote = await fixture(t, {
    selection: {
      enable: [],
      disable: ["inkbox_list_contacts", "inkbox_schedule_add"],
    },
  });
  const listed = await remote.listed();
  for (const name of ["inkbox_contacts_list", "inkbox_schedule_add"]) {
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

test("INKBOX_REMOTE_TOOLS_EXCLUDE removes operations from the catalog and refuses them", async (t) => {
  const remote = await fixture(t, {
    remoteToolsExclude: ["inkbox_schedule_add", "inkbox_schedule_list"],
  });
  const listed = await remote.listed();
  assert.ok(!listed.includes("inkbox_schedule_add"));
  assert.ok(!listed.includes("inkbox_schedule_list"));
  await assert.rejects(remote.call("inkbox_schedule_list"), /not enabled/);
  await assert.rejects(remote.call("inkbox_schedule_add"), /not enabled/);
  assert.equal(remote.execute.mock.callCount(), 0);
});

test("a read-only catalog operation runs without asking under ask", async (t) => {
  const remote = await fixture(t);
  await remote.call("inkbox_schedule_list");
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
    outbound: { approval: "ask", allowedRecipients: ["+12025550101", "Reader@example.com"] },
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
  await assert.rejects(remote.call("inkbox_schedule_add"), /allowlist/);
  assert.equal(remote.execute.mock.callCount(), 0);
  // Reads are not sends.
  await remote.call("inkbox_schedule_list");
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
