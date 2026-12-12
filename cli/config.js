import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { problem } from "./errors.js";

/** INKBOX_REMOTE_TOOLS_EXCLUDE: remote operations removed from the catalog. */
export function remoteToolsExclude(env = process.env) {
  return (env.INKBOX_REMOTE_TOOLS_EXCLUDE ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

export function configHome(env = process.env) {
  return path.resolve(
    env.INKBOX_PI_HOME || path.join(env.HOME || homedir(), ".inkbox-pi"),
  );
}

export function readProfile(home) {
  try {
    const value = JSON.parse(
      readFileSync(path.join(home, "config.json"), "utf8"),
    );
    if (!value || Array.isArray(value) || typeof value !== "object")
      throw problem("Invalid profile");
    return value;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw problem(
      "Cannot read Inkbox Pi config.json. Check the file and its permissions.",
    );
  }
}

export function saveProfile(home, data) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const temp = path.join(home, ".config-" + randomUUID());
  try {
    writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temp, path.join(home, "config.json"));
  } finally {
    rmSync(temp, { force: true });
  }
}

export function normalizeOrigin(url) {
  const parsed = new URL(url);
  if (
    (parsed.protocol !== "https:" &&
      !(
        parsed.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
      )) ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    throw problem("Use an HTTPS API origin (or a loopback HTTP origin).");
  }
  return parsed.origin;
}

// The shared SDK profile uses `key = value` lines. Bind its key and signing
// secret to its origin/identity rather than independently mixing sources.
function readSharedProfile(accountHome) {
  let contents;
  try {
    contents = readFileSync(
      path.join(accountHome, ".inkbox", "config"),
      "utf8",
    );
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  const profile = {};
  for (const line of contents.split("\n")) {
    const match = line.match(
      /^\s*(api_key|base_url|identity|signing_key)\s*=\s*(.*?)\s*$/,
    );
    if (match) profile[match[1]] = match[2].replace(/^['"]|['"]$/g, "");
  }
  return profile;
}

export function signingKeyDigest(key) {
  return createHash("sha256").update(key).digest("hex");
}

function optionalOrigin(value) {
  try {
    return normalizeOrigin(value || "https://inkbox.ai");
  } catch {
    return undefined;
  }
}

export function sharedSigningKey(baseUrl, identity, env = process.env) {
  const shared = readSharedProfile(env.HOME || homedir());
  if (
    identity &&
    (shared.identity || "").replace(/^@/, "") === identity &&
    optionalOrigin(shared.base_url) === baseUrl
  )
    return shared.signing_key;
}

export function loadConfig(env = process.env) {
  const home = configHome(env);
  const saved = readProfile(home);
  const shared = readSharedProfile(env.HOME || homedir());
  const sharedOrigin = optionalOrigin(shared.base_url);
  const sharedIdentity = (shared.identity || "").replace(/^@/, "");
  const baseUrl = normalizeOrigin(
    env.INKBOX_BASE_URL ||
      saved.baseUrl ||
      shared.base_url ||
      "https://inkbox.ai",
  );
  const sameOrigin =
    normalizeOrigin(saved.baseUrl || "https://inkbox.ai") === baseUrl;
  const identity = (
    env.INKBOX_IDENTITY ||
    env.INKBOX_AGENT_IDENTITY ||
    env.INKBOX_AGENT_HANDLE ||
    (sameOrigin && saved.identity) ||
    (sharedOrigin === baseUrl && sharedIdentity) ||
    ""
  ).replace(/^@/, "");
  const sharedMatches = baseUrl === sharedOrigin && identity === sharedIdentity;
  const sameIdentity = sameOrigin && identity === saved.identity;
  const signingCandidate =
    env.INKBOX_SIGNING_KEY ||
    (sameIdentity && saved.signingKey) ||
    (sharedMatches && sharedIdentity && shared.signing_key) ||
    "";
  const signingKey =
    signingCandidate &&
    sameIdentity &&
    saved.invalidSigningKeyDigest === signingKeyDigest(signingCandidate)
      ? ""
      : signingCandidate;
  const publicUrl =
    env.INKBOX_PI_PUBLIC_URL || (sameIdentity && saved.publicUrl) || undefined;
  const port = Number(
    env.INKBOX_PI_PORT || saved.port || (publicUrl ? 18793 : 0),
  );
  if (
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535 ||
    (publicUrl && port === 0)
  ) {
    throw problem(
      "Invalid INKBOX_PI_PORT. A fixed port is required with a public URL.",
    );
  }
  function listSetting(name, field) {
    const raw = env[name];
    const list =
      raw === undefined
        ? (sameIdentity && saved[field]) || []
        : raw
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
    if (!Array.isArray(list) || list.some((v) => typeof v !== "string"))
      throw problem("Expected a list of strings for " + field + ".");
    return list;
  }
  // An empty variable is unset. Saved values belong to the saved identity.
  function flag(name, field, fallback) {
    const value =
      (env[name] === "" ? undefined : env[name]) ??
      (sameIdentity ? saved[field] : undefined) ??
      fallback;
    if (value === true || value === false) return value;
    const text = String(value).trim().toLowerCase();
    if (text === "true") return true;
    if (text === "false") return false;
    throw problem(
      "Choose true or false for " +
        field +
        " (" +
        name +
        " in the environment).",
    );
  }
  const slackEnabled = flag("INKBOX_SLACK_ENABLED", "slackEnabled", false);
  const groupReplyMode =
    env.INKBOX_GROUP_REPLY_MODE ||
    (sameIdentity && saved.groupReplyMode) ||
    "auto";
  const companionResponseMode =
    env.INKBOX_COMPANION_RESPONSE_MODE ||
    (sameIdentity && saved.companionResponseMode) ||
    "safe";
  if (!["auto", "mention"].includes(groupReplyMode))
    throw problem(
      "Choose auto or mention for groupReplyMode (INKBOX_GROUP_REPLY_MODE).",
    );
  if (!["safe", "relaxed"].includes(companionResponseMode))
    throw problem(
      "Choose safe or relaxed for companionResponseMode (INKBOX_COMPANION_RESPONSE_MODE).",
    );
  const permissionTimeoutS = Number(
    (env.INKBOX_PERMISSION_TIMEOUT_S || undefined) ??
      (sameIdentity ? saved.permissionTimeoutS : undefined) ??
      600,
  );
  if (
    !Number.isInteger(permissionTimeoutS) ||
    permissionTimeoutS < 10 ||
    permissionTimeoutS > 1500
  )
    throw problem(
      "permissionTimeoutS (INKBOX_PERMISSION_TIMEOUT_S) must be between 10 and 1500 seconds.",
    );
  return {
    home,
    baseUrl,
    identity,
    publicUrl,
    port,
    // Events arrive on the loopback listener only: no tunnel and no subscriptions.
    localDelivery:
      env.INKBOX_DELIVERY_MODE?.trim().toLowerCase() === "local",
    groupReplyMode,
    companionResponseMode,
    slackEnabled,
    contactMemories: flag(
      "INKBOX_CONTACT_MEMORIES_ENABLED",
      "contactMemories",
      true,
    ),
    permissionTimeoutS,
    // Run Inkbox tools without the per-call question. Pi's own tools still ask.
    autoApproveInkboxTools: flag(
      "INKBOX_PI_AUTO_APPROVE_INKBOX_TOOLS",
      "autoApproveInkboxTools",
      false,
    ),
    // Run every tool in a messaging turn without asking anyone.
    yolo: flag("INKBOX_PI_YOLO", "yolo", false),
    // Pi tools that run in a messaging turn without asking the conversation.
    autoAllowedTools:
      env.INKBOX_PI_AUTO_ALLOWED_TOOLS === undefined &&
      !(sameIdentity && saved.autoAllowedTools)
        ? undefined
        : listSetting("INKBOX_PI_AUTO_ALLOWED_TOOLS", "autoAllowedTools"),
    apiKey:
      env.INKBOX_API_KEY ||
      (sameIdentity && saved.apiKey) ||
      (sharedMatches && shared.api_key) ||
      "",
    signingKey,
    projectDirectory: path.resolve(
      env.INKBOX_PI_PROJECT_DIR || saved.projectDirectory || process.cwd(),
    ),
    piBin: env.INKBOX_PI_BIN || saved.piBin || "pi",
    tunnelName:
      env.INKBOX_PI_TUNNEL_NAME ||
      (sameIdentity && saved.tunnelName) ||
      identity,
    allowedSenders: listSetting("INKBOX_PI_ALLOWED_SENDERS", "allowedSenders"),
    remoteToolsExclude: remoteToolsExclude(env),
    tools: (sameIdentity && saved.tools) || {},
    outbound: (sameIdentity && saved.outbound) || {},
  };
}
