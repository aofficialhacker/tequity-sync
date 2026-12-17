// R12: logs never carry personal data. Phone, email and name values are masked.
const PII = new Set(['phone', 'email', 'fullName', 'name']);

function redact(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(redact);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, PII.has(k) && x != null ? '***' : redact(x)]));
  }
  return v;
}

export function log(component: string, msg: string, data?: Record<string, unknown>): void {
  if (process.env.QUIET === '1') return;
  const line = data ? `${msg} ${JSON.stringify(redact(data))}` : msg;
  console.log(`[${new Date().toISOString()}] ${component}: ${line}`);
}
