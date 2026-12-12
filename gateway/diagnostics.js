import { modelRefusalReason, modelRefusalReply } from "@inkbox/sdk";
import { problem } from "../cli/errors.js";

const descriptions = {
  "pi-binary":
    "Pi could not start. Check INKBOX_PI_BIN, PATH, and the configured project directory.",
  "pi-model":
    "No usable Pi model was selected. Select a model in Pi before starting the gateway.",
  "pi-auth":
    "Pi model credentials are unavailable. Log in with Pi or configure the model credential for this service.",
  "pi-quota":
    "The model provider refused the request because the account is out of quota or credit.",
  "pi-unavailable":
    "The model provider is unavailable or rate limited. Try again later.",
  "pi-timeout": "Pi timed out. Check the model connection and configuration.",
  "pi-incomplete": "Pi returned an incomplete or interrupted answer.",
  "pi-protocol":
    "Pi returned an unexpected response. Check the installed Pi version.",
  "pi-turn":
    "Pi could not complete its turn. Check model access with inkbox-pi doctor.",
};

const MODEL_FAILURES = {
  "pi-auth": "model_auth_failed",
  "pi-quota": "model_quota_exceeded",
  "pi-unavailable": "model_unavailable",
};
const QUOTA =
  /insufficient[_ ]quota|quota[_ ]exceeded|exceeded your current quota|credit balance is too low|insufficient[_ ](?:balance|credits?|funds)|spending limit|payment[_ ]required|\b402\b/i;
const AUTH =
  /unauthori[sz]ed|authentication|invalid.api.key|incorrect api key|no api key|permission[_ ]error|\b40[13]\b/i;
const UNAVAILABLE =
  /rate[_ ]limit|overloaded|temporarily unavailable|service unavailable|internal server error|bad gateway|gateway timeout|\b(?:429|5\d\d)\b/i;

/** The category of a model error Pi reported, or the fallback when it is not a provider refusal. */
export function modelProblem(detail, fallback = "pi-turn") {
  const refusal = modelRefusalReason(detail);
  if (refusal)
    return refusal === "customer_model_key_rejected" ? "pi-auth" : "pi-quota";
  if (QUOTA.test(detail)) return "pi-quota";
  if (AUTH.test(detail)) return "pi-auth";
  if (UNAVAILABLE.test(detail)) return "pi-unavailable";
  return fallback;
}

/** A failed model call. A refusal for account reasons carries the reply to send; nothing else does. */
export function modelFailure(detail, fallback) {
  const refusal = modelRefusalReply(detail);
  return Object.assign(
    hostProblem(modelProblem(detail, fallback)),
    refusal ? { refusal } : {},
  );
}

export function modelFailureCode(category) {
  return MODEL_FAILURES[category];
}

export function hostProblem(category) {
  return Object.assign(problem(descriptions[category]), { category });
}

export function failureCategory(error, fallback = "gateway") {
  if (Object.hasOwn(descriptions, error?.category)) return error.category;
  const code = error?.statusCode;
  if (Number.isInteger(code) && code >= 400 && code <= 599)
    return "inkbox-http-" + code;
  if (error?.name === "InkboxConnectionError") return "inkbox-connection";
  if (error?.code === "ENOSPC") return "storage-full";
  if (error?.code === "EACCES" || error?.code === "EPERM")
    return "permission-denied";
  return fallback;
}

export function startupProblem(stage, error) {
  if (error?.operatorMessage) return error;
  if (error?.code === "EADDRINUSE")
    return problem(
      "The local gateway port is already in use. Stop the other listener or choose another port.",
    );
  return problem(
    "Gateway " +
      stage +
      " failed (" +
      failureCategory(error) +
      "). Check the selected identity and configuration with inkbox-pi doctor.",
  );
}
