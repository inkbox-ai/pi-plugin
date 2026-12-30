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
const PROTOCOLS = {
  openai: "responses",
  anthropic: "messages",
  deepseek: "chat_completions",
  openrouter: "chat_completions",
};
const APIS = {
  openai: "openai-responses",
  anthropic: "anthropic-messages",
  deepseek: "openai-completions",
  openrouter: "openai-completions",
};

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
  routes,
  model = models?.[0],
}) {
  if (!Object.hasOwn(APIS, provider))
    throw problem("Unsupported managed model provider.");
  if (
    !Array.isArray(models) ||
    !models.length ||
    models.some((id) => typeof id !== "string" || !id.trim()) ||
    !models.includes(model)
  )
    throw problem("Choose the managed model from a list of model IDs.");
  if (routes !== undefined && (
    !Array.isArray(routes) || routes.length !== models.length ||
    new Set(models).size !== models.length ||
    routes.some((route, index) =>
      route?.id !== models[index] || !Object.hasOwn(APIS, route.provider) ||
      route.protocol !== PROTOCOLS[route.provider] ||
      (route.id === model && route.provider !== provider) ||
      !Number.isSafeInteger(route.context_window) ||
      !Number.isSafeInteger(route.max_output_tokens) ||
      route.max_output_tokens < 1 || route.max_output_tokens > route.context_window)
  )) throw problem("Invalid managed model routes.");
  if (routes && apiKey !== undefined)
    throw problem("Supply catalog credentials through the launch environment.");
  if (!routes && (typeof apiKey !== "string" || !apiKey))
    throw problem("The model gateway key is required.");
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.search || url.hash)
    throw problem("The model gateway needs an HTTP or HTTPS base URL.");
  const base = url.href.replace(/\/+$/, "");
  const endpoint = (name) => name === "anthropic" ? base.replace(/\/v1$/, "") : base;
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const modelsFile = join(agentDir, "models.json");
  const catalog = readObject(modelsFile);
  catalog.providers = {
    ...catalog.providers,
    [MANAGED_PROVIDER]: {
      name: "Inkbox",
      // Pi's Anthropic client adds /v1 to the base itself.
      baseUrl: endpoint(provider),
      api: APIS[provider],
      // Without it Pi sends tools without `strict`, which the Responses API reads as strict.
      ...(!routes && provider === "openai" ? { compat: { supportsStrictMode: true } } : {}),
      // A literal key: Pi reads a leading ! as a command and $ as a variable.
      apiKey: routes ? "$COMPUTERS_PI_GATEWAY_KEY" : apiKey.replaceAll("$", "$$$$").replace(/^!/, "$$!"),
      models: models.map((id, index) => {
        const route = routes?.[index];
        const name = route?.provider ?? provider;
        return {
          id, name: id,
          input: APIS[name] === "openai-completions" ? ["text"] : ["text", "image"],
          ...(route && {
            baseUrl: endpoint(name),
            api: APIS[name],
            contextWindow: route.context_window,
            maxTokens: route.max_output_tokens,
            ...(name === "openai" && { compat: { supportsStrictMode: true } }),
          }),
        };
      }),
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
