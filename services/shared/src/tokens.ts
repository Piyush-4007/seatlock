import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Waiting-room tokens. Deliberately simple, dot-separated fields + HMAC-SHA256 hex,
 * so the CloudFront Function (edge/admission.js) can verify them with nothing but
 * split() and crypto.createHmac(): no base64 or JSON decoding at the edge.
 *
 *   queue ticket:     q.<eventId>.<buyerId>.<position>.<joinedAtS>.<sig>
 *   admission token:  a.<eventId>.<buyerId>.<expS>.<nonce>.<sig>
 *
 * Every field is [A-Za-z0-9_-] or digits, so '.' can never appear inside a field.
 */

const FIELD = /^[A-Za-z0-9_-]{1,64}$/;

function sign(key: string, body: string): string {
  return createHmac('sha256', key).update(body).digest('hex');
}

function verifySig(key: string, body: string, sig: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(sig)) return false;
  const a = Buffer.from(sign(key, body), 'hex');
  const b = Buffer.from(sig, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function checkFields(...fields: string[]) {
  for (const f of fields)
    if (!FIELD.test(f)) throw new Error(`bad token field ${JSON.stringify(f)}`);
}

export interface QueueTicket {
  eventId: string;
  buyerId: string;
  position: number;
  joinedAtS: number;
}

export function signQueueTicket(key: string, t: QueueTicket): string {
  checkFields(t.eventId, t.buyerId, String(t.position), String(t.joinedAtS));
  const body = `q.${t.eventId}.${t.buyerId}.${t.position}.${t.joinedAtS}`;
  return `${body}.${sign(key, body)}`;
}

export function verifyQueueTicket(key: string, token: string): QueueTicket | undefined {
  const p = token.split('.');
  if (p.length !== 6 || p[0] !== 'q') return undefined;
  const [, eventId, buyerId, pos, joined, sig] = p as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (!verifySig(key, p.slice(0, 5).join('.'), sig)) return undefined;
  return { eventId, buyerId, position: Number(pos), joinedAtS: Number(joined) };
}

export interface AdmissionToken {
  eventId: string;
  buyerId: string;
  expS: number;
  /** One hold per admission: the nonce is consumed by the first POST /holds. */
  nonce: string;
}

export function signAdmission(key: string, t: AdmissionToken): string {
  checkFields(t.eventId, t.buyerId, String(t.expS), t.nonce);
  const body = `a.${t.eventId}.${t.buyerId}.${t.expS}.${t.nonce}`;
  return `${body}.${sign(key, body)}`;
}

/**
 * Verifies signature and expiry. `graceS` lets read-only calls (GET order status)
 * keep working for a while after the booking window closed.
 */
export function verifyAdmission(
  key: string,
  token: string,
  nowS: number,
  graceS = 0,
): AdmissionToken | undefined {
  const p = token.split('.');
  if (p.length !== 6 || p[0] !== 'a') return undefined;
  const [, eventId, buyerId, exp, nonce, sig] = p as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (!verifySig(key, p.slice(0, 5).join('.'), sig)) return undefined;
  const expS = Number(exp);
  if (!Number.isFinite(expS) || nowS > expS + graceS) return undefined;
  return { eventId, buyerId, expS, nonce };
}

/** Deterministic per (ticket): re-checking status can't mint a second hold. */
export function admissionNonce(key: string, ticket: QueueTicket): string {
  return createHmac('sha256', key)
    .update(`nonce.${ticket.eventId}.${ticket.buyerId}.${ticket.position}`)
    .digest('hex')
    .slice(0, 32);
}
