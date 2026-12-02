/** One line for the trusted host's terminal: no control characters, nothing token- or key-shaped, at most 200 characters. */
export function hostLine(text: string): string {
  const line = text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/-----BEGIN[^]*?(?:-----END[^-]*-----|$)/g, '[redacted]')
    .replace(/(?:ya29\.|1\/\/|eyJ|GOCSPX-)[\w./+=-]*/g, '[redacted]')
    .replace(/[A-Za-z0-9_+/=-]{48,}/g, '[redacted]').trim();
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
}

function credentialReason(error: unknown): string {
  // JSON parser messages quote the input, which here is a credential file. Never show that text.
  if (error instanceof SyntaxError) return 'Google credentials unavailable: the credential file is not valid JSON';
  return `Google credentials unavailable: ${error instanceof Error ? error.message : 'unknown error'}`;
}

function operationReason(error: unknown): string {
  if (error instanceof SyntaxError) return 'Cloud Logging returned a response that is not JSON';
  if (!(error instanceof Error)) return 'Cloud Logging request failed';
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return 'Cloud Logging request interrupted (deadline or cancellation)';
  const cause = (error as { cause?: { code?: unknown; message?: unknown } }).cause;
  if (error instanceof TypeError && cause)
    return `Cloud Logging endpoint unreachable (${typeof cause.code === 'string' ? cause.code : String(cause.message ?? 'network error')})`;
  return error.message.startsWith('Cloud Logging') ? error.message : `Cloud Logging read not attempted: ${error.message}`;
}

export function credentialFailureLine(error: unknown): string {
  return hostLine(credentialReason(error));
}

export function loggingFailureLine(error: unknown): string {
  return hostLine(operationReason(error));
}
