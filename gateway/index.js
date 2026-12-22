import { slackConnectionStatus } from "./identity-status.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { verifyWebhook } from "@inkbox/sdk";
import { connect } from "@inkbox/sdk/tunnels/connect";
import { checkPiModel } from "./preflight.js";
import { startupProblem } from "./diagnostics.js";
import { problem } from "../cli/errors.js";
import { InvalidExternalEvent } from "./external.js";
import {
  createClient,
  signingKeyReady,
  verifiedIdentity,
} from "../cli/setup.js";
import { subscribe } from "./channels.js";
import { createGatewayRuntime } from "./runtime.js";
export { createGatewayRuntime };
export { createChatHost } from "./chat.js";
export { hostedDiagnostics } from "./hosted-diagnostics.js";
export { MANAGED_PROVIDER, writeManagedModels } from "./models.js";
export { loadConfig } from "../cli/config.js";

const BODY_LIMIT = 2 * 1024 * 1024;

/**
 * With `admitVerified`, each verified event is handed to the delivery owner,
 * which answers the sender, instead of being queued here.
 */
export function webhookHandler(signingKey, acceptVerified, admitVerified) {
  return async (req, res) => {
    const end = (code) => {
      res.writeHead(code);
      res.end();
    };
    if (req.url === "/health" && req.method === "GET") return end(200);
    if (req.url?.split("?")[0] !== "/webhook") return end(404);
    if (req.method !== "POST") return end(405);
    let chunks = [],
      length = 0;
    try {
      for await (const chunk of req) {
        length += chunk.length;
        if (length > BODY_LIMIT) return end(413);
        chunks.push(chunk);
      }
      const payload = Buffer.concat(chunks);
      let verified = false;
      try {
        const timestamp = req.headers["x-inkbox-timestamp"];
        verified =
          Boolean(signingKey && req.headers["x-inkbox-request-id"]) &&
          /^\d+$/.test(timestamp) &&
          Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300 &&
          verifyWebhook({ payload, headers: req.headers, secret: signingKey });
      } catch {
        /* Invalid signatures fail closed. */
      }
      if (!verified) return end(401);
      let event;
      try {
        event = JSON.parse(payload);
      } catch {
        return end(400);
      }
      if (
        typeof event?.id !== "string" ||
        !event.id ||
        typeof event.event_type !== "string"
      )
        return end(400);
      if (!admitVerified) {
        acceptVerified(event);
        return end(202);
      }
      const admission = await admitVerified({
        provider: "inkbox",
        verified: true,
        eventType: event.event_type,
        requestId: req.headers["x-inkbox-request-id"],
        body: event,
        headers: req.headers,
      });
      if (!admission) return end(500);
      if (typeof admission !== "object") return end(202);
      res.writeHead(admission.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(admission.body));
    } catch (error) {
      if (!res.headersSent)
        end(error instanceof InvalidExternalEvent ? 400 : 503);
    }
  };
}

export async function startGateway(config) {
  if (!config.signingKey || !config.apiKey || !config.identity)
    throw problem("Run inkbox-pi setup before starting the gateway.");
  if (
    config.publicUrl &&
    (!config.port || !/^https:\/\//i.test(config.publicUrl))
  ) {
    throw problem("A public URL needs HTTPS and a fixed local port.");
  }
  if (config.localDelivery && (config.publicUrl || !config.port))
    throw problem(
      "Local delivery needs a fixed local port and no public URL.",
    );
  const client = createClient(config.apiKey, config.baseUrl);
  await checkPiModel(config);
  let runtime, identity;
  try {
    identity = await verifiedIdentity(client, config.identity);
  } catch (error) {
    throw startupProblem("identity verification", error);
  }
  try {
    // Local delivery is signed with the hosting platform's delivery key, not the identity's.
    if (!config.localDelivery && !(await signingKeyReady(config, identity)))
      throw problem(
        "Webhook signing key is missing or has changed. Rerun inkbox-pi setup before starting the gateway.",
      );
  } catch (error) {
    throw startupProblem("signing key verification", error);
  }
  // Slack installation and local opt-in are independent. A failed optional
  // lookup must not block the other channels or be reported as disconnected.
  const slackConnected = await slackConnectionStatus(client, identity.id);
  try {
    runtime = createGatewayRuntime(
      config,
      { client, identity, ...(config.logger ? { logger: config.logger } : {}) },
      { paused: true, slackConnected },
    );
  } catch (error) {
    throw startupProblem("state initialization", error);
  }
  const server = createServer(
    webhookHandler(
      config.signingKey,
      runtime.acceptVerified,
      config.admitVerified,
    ),
  );
  server.requestTimeout = 15_000;
  let listener,
    closeTask,
    stopping = false;
  async function cleanup() {
    stopping = true;
    try {
      await listener?.close();
    } finally {
      if (server.listening) {
        const ended = new Promise((resolve) => server.close(resolve));
        server.closeAllConnections();
        await ended;
      }
      await runtime.close();
    }
  }
  function close() {
    return (closeTask ??= cleanup());
  }
  let stage = "listener setup";
  try {
    server.listen(config.port ?? 0, "127.0.0.1");
    await once(server, "listening");
    let publicUrl = config.publicUrl ?? "";
    let failed = runtime.failed;
    if (!publicUrl && !config.localDelivery) {
      stage = "tunnel connection";
      const connected = Promise.withResolvers();
      listener = await connect(client, {
        name: config.tunnelName || identity.agentHandle,
        forwardTo: "http://127.0.0.1:" + server.address().port,
        installSignalHandlers: false,
        onStatus(status) {
          if (status === "connected") connected.resolve();
        },
      });
      const served = listener.wait().then(
        () => {
          if (!stopping)
            throw problem(
              "The Inkbox tunnel closed. Check its connection before restarting.",
            );
        },
        (error) => {
          if (!stopping) throw startupProblem("tunnel connection", error);
        },
      );
      failed = Promise.race([served, runtime.failed]);
      failed.catch(() => {});
      const timeout = setTimeout(
        () =>
          connected.reject(
            problem(
              "Inkbox tunnel connection timed out. Check connectivity and the tunnel name.",
            ),
          ),
        15_000,
      );
      try {
        await Promise.race([connected.promise, failed]);
      } finally {
        clearTimeout(timeout);
      }
      publicUrl = listener.publicUrl;
    }
    if (!config.localDelivery && !config.subscriptionsManagedExternally) {
      stage = "webhook subscription setup";
      await subscribe(
        client,
        identity,
        new URL("/webhook", publicUrl).href,
        config,
      );
    }
    runtime.start();
    return {
      publicUrl,
      identity,
      failed,
      close,
      ready: () => server.listening && !stopping,
      async dispatchVerified(id, event) {
        if (!event?.verified || event.provider !== "inkbox")
          throw new Error("Verified Inkbox admission is required.");
        if (event.body?.id !== id || event.eventType !== event.body.event_type)
          throw new Error("The delivery and its event disagree.");
        if (event.body.hosted_delivery && "conversation" in event.body.hosted_delivery)
          return runtime.dispatchConversation(event.body);
        return runtime.dispatch(event.body);
      },
      eventState: runtime.outcome,
      quarantineDelivery: runtime.quarantine,
      activity: runtime.activity,
    };
  } catch (error) {
    await close();
    throw startupProblem(stage, error);
  }
}
