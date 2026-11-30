export function problem(message) {
  return Object.assign(new Error(message), { operatorMessage: message });
}

export function operatorError(error) {
  if (error?.operatorMessage) return error.operatorMessage;
  if (error?.statusCode === 401)
    return "Inkbox did not accept the API key. Run inkbox-pi setup --replace-key or bootstrap --api-key-stdin.";
  if (error?.statusCode === 403)
    return "Inkbox denied this operation. Check the selected identity and its permissions.";
  if (error?.statusCode === 404)
    return "Inkbox could not find that identity. Check the handle and the API origin.";
  if (error?.statusCode === 409)
    return "Inkbox reported a conflict. The handle may already be taken; choose another.";
  if (error?.statusCode === 422)
    return "Inkbox did not accept a value. Check the handle and email address and try again.";
  if (error?.statusCode === 429)
    return "Inkbox is limiting requests right now. Wait a moment and try again.";
  // The argument parser's own message names the option, never a secret.
  if (String(error?.code).startsWith("ERR_PARSE_ARGS"))
    return error.message + " Run inkbox-pi help.";
  if (error?.name === "AbortError" || error?.code === "ABORT_ERR")
    return "Cancelled. Nothing more was changed; run the command again to continue.";
  if (error?.name === "InkboxConnectionError")
    return "Could not reach Inkbox. Check the configured API origin and network connection.";
  return "Command failed. Check your configuration and run inkbox-pi doctor.";
}
