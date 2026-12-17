import { createHmac, timingSafeEqual } from 'node:crypto';

// R12 / A12: webhooks carry X-Signature = hex HMAC-SHA256 of the raw body with a shared secret.
// Checked on the raw bytes, in constant time, before anything is parsed.

export function sign(body: string | Buffer, secret: string): string {
  return createHmac('sha256', secret).update(body).digest('hex');
}

export function verify(body: Buffer, signature: string | undefined, secret: string): boolean {
  if (!signature) return false;
  const expected = Buffer.from(sign(body, secret), 'hex');
  let given: Buffer;
  try {
    given = Buffer.from(signature, 'hex');
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}
