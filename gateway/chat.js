import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { MANAGED_PROVIDER } from "./models.js";
import {
  DEFAULT_AUTO_ALLOWED_TOOLS,
  TURN_TOOLS,
  turnProfile,
  useProjectDirectory,
} from "./pi.js";
import { PERMISSION_TITLE, parsePermission } from "./pi-rpc.js";
import { piEnvironment, turnFlags } from "./preflight.js";

const packagePath = (relative) =>
  fileURLToPath(new URL(relative, import.meta.url));
const bounded = (value, max = 16384) => String(value ?? "").slice(0, max);
const RECORD_LIMIT = 16_000_000;
const COMMAND_TIMEOUT_MS = 120_000;
const DIALOGS = ["select", "confirm", "input", "editor"];
const textOf = (message) =>
  (Array.isArray(message?.content) ? message.content : [])
    .filter((block) => block?.type === "text")
    .map((block) => block.text ?? "")
    .join("");

/**
 * Runs chat turns with `pi --mode rpc`. Runs are taken
 * one at a time; each resumes the Pi session kept for its `session_id`.
 * Events, approvals and cancellation follow the hosted chat contract.
 */
export function createChatHost(config) {
  return new ChatHost(config);
}

class ChatHost {
  constructor(config) {
    if (!config?.home || !Array.isArray(config.models) || !config.models.length)
      throw new Error("Chat needs a state directory and its models.");
    this.config = config;
    this.provider = config.provider ?? MANAGED_PROVIDER;
    this.directory = join(config.home, "chat");
    this.runs = new Map();
    this.queue = Promise.resolve();
    this.pending = new Map();
    this.commands = 0;
    this.closed = false;
  }

  start(spec) {
    const previous = this.runs.get(spec?.run_id);
    if (previous) {
      if (JSON.stringify(previous.spec) !== JSON.stringify(spec))
        throw new Error("Conflicting run");
      return;
    }
    if (
      this.closed ||
      typeof spec?.run_id !== "string" ||
      typeof spec.session_id !== "string" ||
      typeof spec.prompt !== "string" ||
      !this.config.models.includes(spec.model) ||
      ((this.config.scoped || spec.model_key !== undefined) &&
        (typeof spec.model_key !== "string" || !/^[A-Za-z0-9_-]+$/.test(spec.model_key))) ||
      this.runs.size >= 128 ||
      [...this.runs.values()].some(
        (run) => !run.done && run.spec.session_id === spec.session_id,
      )
    )
      throw new Error("Native admission unavailable");
    const run = {
      spec,
      events: [],
      sequence: 0,
      returned: 0,
      requests: new Map(),
      done: false,
      failed: false,
      cancelled: false,
      messages: 0,
    };
    this.runs.set(spec.run_id, run);
    run.task = this.queue
      .then(() => this.execute(run))
      .catch(() => {
        run.failed = true;
      })
      .finally(async () => {
        if (run.spec.model_key) await this.stopChild();
        if (this.active === run) this.active = undefined;
        run.done = true;
        run.requests.clear();
      });
    this.queue = run.task;
  }

  async execute(run) {
    if (run.cancelled) return;
    if (run.spec.model_key) await this.stopChild();
    this.ensure(run.spec.model_key);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const file = join(
      this.directory,
      createHash("sha256").update(run.spec.session_id).digest("hex") +
        ".jsonl",
    );
    if (this.session !== file) {
      this.session = undefined;
      if (this.config.projectDirectory)
        useProjectDirectory(file, this.config.projectDirectory);
      const switched = await this.command({
        type: "switch_session",
        sessionPath: file,
      });
      if (switched?.cancelled) throw new Error("Session switch refused");
      this.session = file;
    }
    await this.command({
      type: "set_model",
      provider: this.provider,
      modelId: run.spec.model,
    });
    if (run.cancelled) return;
    const settled = Promise.withResolvers();
    run.settle = settled.resolve;
    this.active = run;
    const accepted = await this.command({
      type: "prompt",
      message: run.spec.prompt,
    });
    if (accepted?.disposition !== "started") return;
    await Promise.race([settled.promise, this.exited]);
    if (!run.settled) throw new Error("Pi ended during the run");
    const stop = run.final?.stopReason;
    if (run.cancelled && stop === "aborted") return;
    if (stop !== "stop") run.failed = true;
  }

  ensure(modelKey) {
    if (this.child) return;
    const env = piEnvironment();
    // A scoped child must never fall back to the event credential.
    if (modelKey) delete env.COMPUTERS_PI_GATEWAY_KEY;
    env.INKBOX_PI_TURN = JSON.stringify({
      modelKey,
      context: this.config.instructions ?? "",
      attended: true,
      autoAllowedTools:
        this.config.autoAllowedTools ?? DEFAULT_AUTO_ALLOWED_TOOLS,
      profile: turnProfile({ ...this.config, yolo: false }),
    });
    const child = spawn(
      this.config.piBin || "pi",
      [
        "--mode",
        "rpc",
        "--no-session",
        "--skill",
        packagePath("../skills"),
        "--tools",
        TURN_TOOLS.map((name) => "+" + name).join(","),
        ...turnFlags,
        "-e",
        packagePath("./turn-extension.ts"),
      ],
      {
        cwd: this.config.projectDirectory,
        env,
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    this.child = child;
    this.exited = new Promise((resolve) => {
      const ended = () => {
        if (this.child === child) {
          this.child = undefined;
          this.session = undefined;
        }
        for (const waiter of [...this.pending.values()])
          waiter.reject(new Error("Pi ended"));
        resolve();
      };
      child.once("exit", ended);
      child.once("error", ended);
    });
    child.stdin.on("error", () => {});
    const decoder = new StringDecoder("utf8");
    let buffer = "",
      oversized = false;
    child.stdout.on("data", (chunk) => {
      buffer += decoder.write(chunk);
      let boundary;
      while ((boundary = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 1);
        // A record too large to hold, such as a run summary, is skipped.
        if (!oversized && line.trim())
          try {
            this.handle(JSON.parse(line));
          } catch {
            this.kill();
          }
        oversized = false;
      }
      if (buffer.length > RECORD_LIMIT) {
        oversized = true;
        buffer = "";
      }
    });
  }

  write(record) {
    const stdin = this.child?.stdin;
    if (!stdin?.writable) throw new Error("Pi is not running");
    stdin.write(JSON.stringify(record) + "\n");
  }

  answer(id, value) {
    try {
      this.write({ type: "extension_ui_response", id, ...value });
    } catch {
      // The process is gone, and the question with it.
    }
  }

  command(record) {
    const id = "inkbox-chat-" + ++this.commands;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiter.reject(new Error("Pi did not answer"));
        // A process that stops answering cannot be trusted with the next run.
        this.kill();
      }, COMMAND_TIMEOUT_MS);
      const settle = (finish) => (value) => {
        clearTimeout(timer);
        this.pending.delete(id);
        finish(value);
      };
      const waiter = { resolve: settle(resolve), reject: settle(reject) };
      this.pending.set(id, waiter);
      try {
        this.write({ ...record, id });
      } catch (error) {
        waiter.reject(error);
      }
    });
  }

  handle(record) {
    if (record.type === "response" && this.pending.has(record.id)) {
      const waiter = this.pending.get(record.id);
      if (record.success) waiter.resolve(record.data);
      else waiter.reject(new Error("Pi refused " + record.command));
      return;
    }
    if (record.type === "extension_ui_request") {
      if (DIALOGS.includes(record.method)) this.dialog(record);
      return;
    }
    const run = this.active;
    if (!run) return;
    const message = record.message;
    switch (record.type) {
      case "message_start":
        if (message?.role === "assistant")
          run.message = run.spec.run_id + ":" + ++run.messages;
        break;
      case "message_update": {
        const update = record.assistantMessageEvent;
        if (update?.type === "text_delta" && update.delta && run.message)
          this.delta(run, run.message, update.delta);
        break;
      }
      case "message_end": {
        if (message?.role !== "assistant") break;
        run.final = message;
        const text = textOf(message);
        if (text && run.message)
          this.emit(run, "message.completed", {
            id: run.message,
            role: "assistant",
            completed: true,
            content: [{ type: "text", text: bounded(text) }],
          });
        break;
      }
      case "tool_execution_start":
        this.emit(run, "tool.started", {
          id: record.toolCallId,
          title: bounded(record.toolName, 256),
          status: "running",
        });
        break;
      case "tool_execution_end":
        this.emit(run, "tool.completed", {
          id: record.toolCallId,
          title: bounded(record.toolName, 256),
          status: record.isError ? "failed" : "completed",
        });
        break;
      case "agent_settled":
        run.settled = true;
        run.settle?.();
        break;
    }
  }

  // Only this package's own approval question reaches the person; any other
  // dialog is cancelled.
  dialog(record) {
    const run = this.active;
    const cancel = () => this.answer(record.id, { cancelled: true });
    if (
      !run ||
      run.cancelled ||
      record.method !== "input" ||
      record.title !== PERMISSION_TITLE
    )
      return cancel();
    let request;
    try {
      request = parsePermission(record.placeholder);
    } catch {
      return cancel();
    }
    if (run.spec.options?.tool_policy === "yolo")
      return this.answer(record.id, { value: "allow" });
    run.requests.set("permission:" + record.id, {
      ui: record.id,
      payload: {
        kind: "approval",
        title: "Tool permission requested",
        detail: request.summary,
        effective_scope: "operation",
        decisions: ["approve_once", "deny"],
      },
    });
  }

  emit(run, type, data) {
    if (run.events.length >= 512) {
      // Nobody is reading this run; stop it rather than lose its output.
      if (!run.failed) {
        run.failed = true;
        this.command({ type: "abort" }).catch(() => {});
      }
      return;
    }
    run.events.push({ seq: ++run.sequence, type, data });
  }

  delta(run, id, text) {
    const last = run.events.at(-1);
    // Streamed text joins the last delta until a poll has returned it.
    if (
      last?.type === "message.delta" &&
      last.data.id === id &&
      last.seq > run.returned &&
      last.data.text.length + text.length <= 16384
    )
      last.data.text += text;
    else this.emit(run, "message.delta", { id, text: bounded(text) });
  }

  poll(id, after = 0) {
    const run = this.runs.get(id);
    if (
      !run ||
      !Number.isSafeInteger(after) ||
      after < 0 ||
      after > run.sequence
    )
      throw new Error("Invalid native cursor");
    run.events = run.events.filter((event) => event.seq > after);
    const events = run.events.slice(0, 16);
    if (events.length) run.returned = Math.max(run.returned, events.at(-1).seq);
    return {
      events,
      last_seq: run.sequence,
      done: run.done,
      failed: run.failed,
      cancelled: run.cancelled,
      requests: [...run.requests].map(([requestId, item]) => ({
        id: requestId,
        payload: item.payload,
      })),
    };
  }

  respond(id, requestId, response) {
    const run = this.runs.get(id);
    const request = run?.requests.get(requestId);
    if (!request || run.cancelled || run.done)
      throw new Error("Interaction retired");
    this.write({
      type: "extension_ui_response",
      id: request.ui,
      value: response?.decision === "approve_once" ? "allow" : "deny",
    });
    run.requests.delete(requestId);
  }

  async cancel(id) {
    const run = this.runs.get(id);
    if (!run) throw new Error("Unknown native run");
    if (run.done) return;
    run.cancelled = true;
    for (const request of run.requests.values())
      this.answer(request.ui, { value: "deny" });
    run.requests.clear();
    if (this.active === run)
      await this.command({ type: "abort" }).catch(() => {});
    // A run still waiting its turn never started.
    else return void (run.done = true);
    await run.task;
  }

  release(id) {
    if (!this.runs.get(id)?.done) throw new Error("Native work has not settled");
    this.runs.delete(id);
  }

  activity() {
    return {
      browser: [...this.runs.values()].filter((run) => !run.done).length,
    };
  }

  kill() {
    const child = this.child;
    if (!child) return;
    // Let Pi end the commands it started before forcing it down.
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
  }

  async close() {
    this.closed = true;
    for (const id of this.runs.keys()) await this.cancel(id).catch(() => {});
    await Promise.allSettled([...this.runs.values()].map((run) => run.task));
    await this.stopChild();
  }

  async stopChild() {
    const child = this.child;
    if (!child) return;
    // Pi ends the commands it started when its input closes.
    child.stdin.end();
    let timer;
    await Promise.race([
      this.exited,
      new Promise((resolve) => {
        timer = setTimeout(resolve, 10_000);
      }),
    ]);
    clearTimeout(timer);
    if (this.child === child) {
      child.kill("SIGKILL");
      await this.exited;
    }
  }
}
