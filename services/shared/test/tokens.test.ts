import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  admissionNonce,
  signAdmission,
  signQueueTicket,
  verifyAdmission,
  verifyQueueTicket,
} from '../src/tokens.js';

const id = fc.stringMatching(/^[A-Za-z0-9_-]{1,20}$/);

describe('waiting-room tokens', () => {
  it('queue tickets round-trip and any single-character change breaks them', () => {
    fc.assert(
      fc.property(
        id,
        id,
        fc.nat(1e9),
        fc.nat(2e9),
        fc.nat(200),
        (eventId, buyerId, position, joinedAtS, at) => {
          const t = signQueueTicket('k', { eventId, buyerId, position, joinedAtS });
          expect(verifyQueueTicket('k', t)).toEqual({ eventId, buyerId, position, joinedAtS });
          expect(verifyQueueTicket('other', t)).toBeUndefined();
          const i = at % t.length;
          const flipped = t.slice(0, i) + (t[i] === 'a' ? 'b' : 'a') + t.slice(i + 1);
          if (flipped !== t)
            expect(verifyQueueTicket('k', flipped)).not.toEqual({
              eventId,
              buyerId,
              position,
              joinedAtS,
            });
        },
      ),
      { numRuns: 2000 },
    );
  });

  it('admission tokens enforce expiry, with an optional grace for reads', () => {
    const t = signAdmission('k', { eventId: 'e', buyerId: 'b', expS: 1000, nonce: 'n' });
    expect(verifyAdmission('k', t, 1000)?.buyerId).toBe('b');
    expect(verifyAdmission('k', t, 1001)).toBeUndefined();
    expect(verifyAdmission('k', t, 1001, 3600)?.buyerId).toBe('b');
    expect(verifyAdmission('k', t, 4601, 3600)).toBeUndefined();
  });

  it('a queue ticket is not an admission token and vice versa', () => {
    const q = signQueueTicket('k', { eventId: 'e', buyerId: 'b', position: 1, joinedAtS: 1 });
    const a = signAdmission('k', { eventId: 'e', buyerId: 'b', expS: 9e9, nonce: 'n' });
    expect(verifyAdmission('k', q, 0)).toBeUndefined();
    expect(verifyQueueTicket('k', a)).toBeUndefined();
  });

  it('the admission nonce is stable per ticket (re-polling cannot mint a second hold)', () => {
    const t = { eventId: 'e', buyerId: 'b', position: 7, joinedAtS: 1 };
    expect(admissionNonce('k', t)).toBe(admissionNonce('k', { ...t, joinedAtS: 99 }));
    expect(admissionNonce('k', t)).not.toBe(admissionNonce('k', { ...t, position: 8 }));
  });

  it('refuses fields that could smuggle a separator', () => {
    expect(() =>
      signAdmission('k', { eventId: 'e.x', buyerId: 'b', expS: 1, nonce: 'n' }),
    ).toThrow();
  });
});
