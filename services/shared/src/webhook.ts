import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Webhook signing, Stripe/Razorpay style: HMAC-SHA256 over `${timestamp}.${rawBody}`.
 * The timestamp is inside the signature, so a captured request can't be replayed
 * later outside the tolerance window.
 */
export const SIGNATURE_HEADER = 'x-mockgw-signature';

export function signWebhook(secret: string, rawBody: string, timestampS: number): string {
  const v1 = createHmac('sha256', secret).update(`${timestampS}.${rawBody}`).digest('hex');
  return `t=${timestampS},v1=${v1}`;
}

export function verifyWebhook(
  secret: string,
  rawBody: string,
  header: string | undefined,
  nowS: number,
  toleranceS = 300,
): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(
    header.split(',').map((kv) => {
      const i = kv.indexOf('=');
      return [kv.slice(0, i).trim(), kv.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  const v1 = parts.v1;
  if (!Number.isFinite(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return false;
  if (Math.abs(nowS - t) > toleranceS) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  return timingSafeEqual(expected, Buffer.from(v1, 'hex'));
}

/** Derives independent sub-keys from one root secret (HMAC as a KDF). */
export function deriveKey(root: string, label: string): string {
  return createHmac('sha256', root).update(`seatlock:${label}`).digest('base64url');
}
