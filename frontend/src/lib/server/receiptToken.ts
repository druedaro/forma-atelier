import { createHmac, timingSafeEqual } from 'node:crypto';
import { getServerEnv } from './env';

const TOKEN_TTL_MS = 1000 * 60 * 60 * 24; // 24h for order confirmation lookup

function getReceiptHmacSecret(): string {
  return (
    getServerEnv('ORDER_RECEIPT_SECRET') ||
    getServerEnv('STRIPE_WEBHOOK_SECRET') ||
    getServerEnv('STRIPE_SECRET_KEY')
  );
}

/**
 * Generates an HMAC-SHA256 signed receipt token scoped to a specific orderId.
 * Returns null if no server secret is configured.
 */
export function signOrderReceiptToken(orderId: string, nowMs = Date.now()): string | null {
  const secret = getReceiptHmacSecret();
  if (!secret || !orderId) return null;

  const exp = nowMs + TOKEN_TTL_MS;
  const payload = `${orderId}.${exp}`;
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${exp}.${sig}`;
}

/**
 * Verifies an order receipt token in constant time and checks expiration.
 */
export function verifyOrderReceiptToken(
  orderId: string,
  token: string | null | undefined,
  nowMs = Date.now()
): boolean {
  const secret = getReceiptHmacSecret();
  if (!secret || !orderId || !token) return false;

  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < nowMs) return false;

  const payload = `${orderId}.${expStr}`;
  const expected = createHmac('sha256', secret).update(payload).digest('base64url');

  const actualBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}
