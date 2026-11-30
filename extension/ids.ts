// Identifiers are placed in request paths. One that carried a path separator
// or a query could address a different resource than the tool is for.
const UNSAFE = /[\s/\\?#%\u0000-\u001f\u007f]|\.\./;
const IDENTIFIER = /(?:Id|Ids|Ts)$|^remotePhoneNumber$/;

export function assertSafeIds(args: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(args)) {
    // A mail Message-ID is sent as a header value, never as part of a path.
    if (key === "inReplyToMessageId" || !IDENTIFIER.test(key)) continue;
    for (const item of Array.isArray(value) ? value : [value])
      if (typeof item === "string" && (item.length > 256 || UNSAFE.test(item)))
        throw new Error("`" + key + "` is not a valid identifier.");
  }
}

const LOCAL_FILE_ARGS = ["attachmentPaths", "mediaPaths", "filePath", "mediaPath"];

/** Whether a call would read a file from this machine and send it. */
export function sendsLocalFile(args: Record<string, unknown>): boolean {
  return LOCAL_FILE_ARGS.some((key) => {
    const value = args[key];
    return Array.isArray(value) ? value.length > 0 : Boolean(value);
  });
}

const MAX_OUTPUT_CHARS = 50_000;
const MAX_OUTPUT_LINES = 2000;

/** Keep one tool result from filling the model's context, and say what was cut. */
export function boundedOutput(text: string): string {
  const lines = text.split("\n");
  let kept =
    lines.length > MAX_OUTPUT_LINES
      ? lines.slice(0, MAX_OUTPUT_LINES).join("\n")
      : text;
  if (kept.length > MAX_OUTPUT_CHARS) kept = kept.slice(0, MAX_OUTPUT_CHARS);
  if (kept.length === text.length) return text;
  return (
    kept +
    "\n\n[Output cut: " +
    (text.length - kept.length) +
    " more characters not shown. Ask for less at a time, for example a smaller limit or one item by its ID.]"
  );
}
