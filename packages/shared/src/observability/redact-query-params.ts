// drizzle-orm >= 0.44 throws DrizzleQueryError with message "Failed query: <sql>\nparams: <values>",
// and the bound values can be emails or encrypted tokens.
const FAILED_QUERY_PREFIX = 'Failed query:';
const PARAMS_MARKER = '\nparams:';
export const REDACTED_PARAMS_LINE = '\nparams: [REDACTED]';

export function isFailedQueryMessage(text: unknown): text is string {
  return typeof text === 'string' && text.startsWith(FAILED_QUERY_PREFIX);
}

/** Cuts everything from "\nparams:" onwards and replaces it with a redaction marker. */
export function redactQueryParams(text: string): string {
  const idx = text.indexOf(PARAMS_MARKER);
  return idx === -1 ? text : text.slice(0, idx) + REDACTED_PARAMS_LINE;
}

/**
 * Redacts the params of `message` wherever it appears inside `text` (e.g. a stack, or a
 * message with cause messages appended), keeping what follows it. Falls back to cutting
 * from "\nparams:" onwards when `message` is not found verbatim.
 */
export function redactQueryParamsIn(text: string, message: string): string {
  const safeMessage = redactQueryParams(message);
  if (safeMessage !== message && text.includes(message)) {
    return text.replace(message, () => safeMessage);
  }
  return redactQueryParams(text);
}
