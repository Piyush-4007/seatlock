import { createHmac, timingSafeEqual } from 'node:crypto';

export interface TicketClaims {
  orderId: string;
  eventId: string;
  buyerId: string;
  seats: { block: string; seat: string }[];
  quantity?: number;
  issuedAt: number;
}

/** A ticket is a signed, self-contained QR payload: `<base64url(json)>.<base64url(hmac)>`. */
export function signTicket(key: string, claims: TicketClaims): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const sig = createHmac('sha256', key).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyTicket(key: string, token: string): TicketClaims | undefined {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return undefined;
  const expected = createHmac('sha256', key).update(payload).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return undefined;
  return JSON.parse(Buffer.from(payload, 'base64url').toString()) as TicketClaims;
}
