/**
 * Operational events: one JSON line on stderr per state change an operator
 * must be able to explain from `docker compose logs` or `journalctl`. Callers
 * pass only fixed vocabulary (event names, operation names, error codes and
 * outcomes); never a secret, a token, a display name or a raw error message.
 */
const SAFE_VALUE = /^[A-Za-z0-9_.:-]{1,64}$/u;

export function formatEvent(event, fields = {}, now = new Date()) {
  if (!SAFE_VALUE.test(event)) throw new TypeError('event name must be fixed vocabulary');
  const record = { at: now.toISOString(), event };
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      record[key] = value;
    } else if (typeof value === 'string' && SAFE_VALUE.test(value)) {
      record[key] = value;
    }
  }
  return `${JSON.stringify(record)}\n`;
}

export function writeEvent(event, fields = {}) {
  try {
    process.stderr.write(formatEvent(event, fields));
  } catch {
    // Logging must never change authority or readiness.
  }
}

/** An error's code, only when it is one of our fixed upper-case codes. */
export function errorCode(error) {
  const code = error?.code;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/u.test(code) ? code : 'UNKNOWN';
}
