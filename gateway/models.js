import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { problem } from "../cli/errors.js";

/** Pi provider ID of the managed models. */
export const MANAGED_PROVIDER = "inkbox";
const APIS = { openai: "openai-responses", anthropic: "anthropic-messages" };

function readObject(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  const value = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw problem("Expected a JSON object in " + file + ".");
  return value;
}

function writeObject(file, value) {
  const temp = file + "." + randomUUID();
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

/**
 * Adds a custom Pi provider for a model gateway to `models.json` and selects
 * one of its models as Pi's default in `settings.json`. Other providers and
 * settings are kept. `baseUrl` is the gateway's OpenAI-style base, ending in `/v1`.
 */
export function writeManagedModels({
  agentDir = process.env.PI_CODING_AGENT_DIR ||
    join(homedir(), ".pi", "agent"),
  provider,
  baseUrl,
  apiKey,
  models,
  model = models?.[0],
}) {
  if (!Object.hasOwn(APIS, provider))
    throw problem("Managed models support the openai and anthropic providers.");
  if (
    !Array.isArray(models) ||
    !models.length ||
    models.some((id) => typeof id !== "string" || !id.trim()) ||
    !models.includes(model)
  )
    throw problem("Choose the managed model from a list of model IDs.");
  if (typeof apiKey !== "string" || !apiKey)
    throw problem("The model gateway key is required.");
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash)
    throw problem("The model gateway needs an HTTP or HTTPS base URL.");
  const base = url.href.replace(/\/+$/, "");
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const modelsFile = join(agentDir, "models.json");
  const catalog = readObject(modelsFile);
  catalog.providers = {
    ...catalog.providers,
    [MANAGED_PROVIDER]: {
      name: "Inkbox",
      // Pi's Anthropic client adds /v1 to the base itself.
      baseUrl: provider === "anthropic" ? base.replace(/\/v1$/, "") : base,
      api: APIS[provider],
      // Without it Pi sends tools without `strict`, which the Responses API reads as strict.
      ...(provider === "openai" ? { compat: { supportsStrictMode: true } } : {}),
      // A literal key: Pi reads a leading ! as a command and $ as a variable.
      apiKey: apiKey.replaceAll("$", "$$$$").replace(/^!/, "$$!"),
      models: models.map((id) => ({ id, name: id, input: ["text", "image"] })),
    },
  };
  writeObject(modelsFile, catalog);
  const settingsFile = join(agentDir, "settings.json");
  writeObject(settingsFile, {
    ...readObject(settingsFile),
    defaultProvider: MANAGED_PROVIDER,
    defaultModel: model,
  });
  return { provider: MANAGED_PROVIDER, model };
}
