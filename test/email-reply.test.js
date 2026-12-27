import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { directReplyReceipt, answersEmail, emailReceipt, matchesEmailBody } from "../extension/email-receipt.js";
import { createGatewayRuntime } from "../gateway/runtime.js";
import { journalDirectory } from "../gateway/journal.js";
import { emailFixture } from "./fixtures/peers.js";

const sent = {
  id: "outbound",
  mailboxId: "mailbox",
  direction: "outbound",
  status: "sent",
  threadId: "owners-chat",
  toAddresses: ["Owner@Example.test"],
};

test("only a confirmed send to this mailbox, conversation and exact audience counts", () => {
  const route = {
    channel: "email",
    conversation: "owners-chat",
    message: "original",
    rfcMessageId: "<original@example.test>",
    replyRecipients: ["owner@example.test"],
  };
  const matches = (fields, inReplyToMessageId) =>
    answersEmail(emailReceipt({ ...sent, ...fields }, { inReplyToMessageId }), route, "mailbox");
  for (const status of ["sent", "queued", "delivered"])
    assert.equal(matches({ status }), true);
  for (const fields of [
    { status: "failed" }, { id: "" }, { mailboxId: "other" },
    { direction: "inbound" }, { threadId: "new" },
    { toAddresses: ["other@example.test"] }, { ccAddresses: ["other@example.test"] },
  ])
    assert.equal(matches(fields), false);
  for (const parent of [route.message, route.rfcMessageId])
    assert.equal(matches({ threadId: "new" }, parent), true);
  const receipt = emailReceipt(sent, { bodyText: "reply" });
  assert.equal(matchesEmailBody(receipt, "reply"), true);
  assert.equal(matchesEmailBody(receipt, "summary"), false);
  assert.equal(answersEmail(receipt, { ...route, channel: "sms" }, "mailbox"), false);
  route.companionReply = { to: route.replyRecipients, cc: ["other@example.test"] };
  assert.equal(answersEmail(receipt, route, "mailbox"), false);
  assert.equal(matches({ toAddresses: ["other@example.test"], ccAddresses: route.replyRecipients }), true);
});

async function setup(t, turn) {
  const home = await mkdtemp(join(tmpdir(), "pi-email-"));
  const config = { home, baseUrl: "https://example.test" };
  const fixture = emailFixture();
  const open = () => createGatewayRuntime(config, {
    ...fixture,
    logger: { error() {} },
    async turn(_, route, file, signal, ask, observe) {
      await writeFile(file, "session");
      return turn(route, observe);
    },
  });
  const state = {
    ...fixture,
    file: join(journalDirectory(config, fixture.identity), "inbox.sqlite"),
    runtime: open(),
    async restart() {
      await state.runtime.close();
      state.runtime = open();
    },
    async wait(id, status) {
      while (state.runtime.eventState(id) !== status)
        await new Promise((resolve) => setTimeout(resolve, 10));
    },
  };
  t.after(async () => {
    await state.runtime.close();
    await rm(home, { recursive: true, force: true });
  });
  return state;
}

test("receipt survives restart before finalization without another tool or automatic reply", { timeout: 6000 }, async (t) => {
  let turns = 0;
  const fixture = await setup(t, (_, observe) => {
    turns++;
    observe.sentEmail(emailReceipt(sent, {}));
    return "Already sent.";
  });
  // Fail exactly between persisting the answer and committing its delivery.
  const db = new DatabaseSync(fixture.file);
  t.after(() => db.close());
  db.exec("CREATE TRIGGER fail_bind BEFORE INSERT ON outbound BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  const event = fixture.event("work", "owners-chat", "Please answer");
  fixture.runtime.acceptVerified(event);
  await fixture.wait("work", "reply");
  db.exec("DROP TRIGGER fail_bind");
  await fixture.restart();
  await fixture.wait("work", "done");
  assert.equal(fixture.runtime.acceptVerified(event), "duplicate");
  assert.equal(turns, 1);
  assert.deepEqual(fixture.replies, []);
  assert.equal(db.prepare("SELECT message FROM outbound").get().message, sent.id);
});

test("an explicit reply followed by a model refusal cannot silence another simultaneous thread", { timeout: 6000 }, async (t) => {
  const pending = Promise.withResolvers();
  const fixture = await setup(t, async (route, observe) => {
    if (route.message === "first") {
      observe.sentEmail(emailReceipt(sent, {}));
      await pending.promise;
      throw Object.assign(new Error("refused"), { refusal: "Quota exhausted." });
    }
    pending.resolve();
    return "Ordinary reply.";
  });
  fixture.runtime.acceptVerified(fixture.event("first", "owners-chat", "First"));
  fixture.runtime.acceptVerified(fixture.event("second", "other-chat", "Second"));
  await fixture.wait("first", "failed");
  await fixture.wait("second", "done");
  assert.deepEqual(fixture.replies.map((reply) => reply.text), ["Ordinary reply."]);
});

test("a sender-only answer must target the current parent, not just the same thread", () => {
  const route = {
    channel: "email", sender: "owner@example.test", conversation: "owners-chat",
    message: "original", rfcMessageId: "<original@example.test>",
    replyRecipients: ["owner@example.test", "copy@example.test"],
  };
  const matches = (parent, fields = {}) =>
    answersEmail(emailReceipt({ ...sent, ...fields }, { inReplyToMessageId: parent }), route, "mailbox");
  assert.equal(matches(route.message), true);
  route.sender = "from@example.test";
  route.replyAddress = "owner@example.test";
  assert.equal(matches(route.message), true);
  assert.equal(matches(route.message, { toAddresses: [route.sender] }), false);
  assert.equal(matches(route.rfcMessageId), true);
  assert.equal(matches("earlier"), false);
  assert.equal(matches(undefined), false);
  assert.equal(matches(route.message, { toAddresses: ["copy@example.test"] }), false);
  assert.equal(matches(route.message, { status: "failed" }), false);
});

for (const outcome of ["accepted", "uncertain", "unrelated", "rejected", "private"]) {
  test("automatic reply after " + outcome + " email tool call", { timeout: 6000 }, async (t) => {
    const fixture = await setup(t, (route, observe) => {
      if (outcome === "rejected") {
        observe.directReply({ ...directReplyReceipt(route.message, { isError: true }), rejected: true });
      } else if (outcome === "private") {
        observe.sentEmail(emailReceipt(sent, { inReplyToMessageId: route.message }));
      } else {
        observe.directReply(directReplyReceipt(outcome === "unrelated" ? "other" : route.message,
          outcome === "uncertain" ? { isError: true } : { structuredContent: sent }));
      }
      return "Final answer.";
    });
    const event = fixture.event("work", "owners-chat", "Please answer privately");
    const source = await fixture.identity.getMessage("work");
    source.replyAllRecipients.cc = ["copy@example.test"];
    source.ccAddresses = event.data.message.cc_addresses = ["copy@example.test"];
    fixture.runtime.acceptVerified(event);
    await fixture.wait("work", "done");
    assert.equal(fixture.replies.length, outcome === "unrelated" ? 1 : 0);
  });
}
