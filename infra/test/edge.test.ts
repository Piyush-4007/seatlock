/**
 * Runs the real CloudFront Function source in Node with a fake `cloudfront` module,
 * and checks it accepts exactly the tokens the Lambda issues (shared/tokens.ts).
 */
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { signAdmission } from '../../services/shared/src/tokens.js';

const src = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../edge/admission.js'),
  'utf8',
);

type Req = { method: string; uri: string; headers: Record<string, { value: string }> };
type Res = { statusCode: number; body?: { data: string } };

function load(kvsKey: string | undefined) {
  const cf = {
    kvs: () => ({
      get: async (k: string) => {
        if (k !== 'admission-key' || kvsKey === undefined) throw new Error('missing key');
        return kvsKey;
      },
    }),
  };
  const body = src.replace(/^import .*$/gm, '') + '\nreturn handler;';
  return new Function('cf', 'crypto', body)(cf, crypto) as (e: {
    request: Req;
  }) => Promise<Req | Res>;
}

const KEY = 'test-admission-key';
const now = () => Math.floor(Date.now() / 1000);
const token = (expS: number, key = KEY) =>
  signAdmission(key, { eventId: 'ev1', buyerId: 'u1', expS, nonce: 'n1' });
const req = (method: string, uri: string, tok?: string): { request: Req } => ({
  request: { method, uri, headers: tok ? { 'x-admission-token': { value: tok } } : {} },
});

describe('edge admission check (CloudFront Function)', () => {
  const handler = load(KEY);

  it('strips /api and lets public routes through without a token', async () => {
    for (const uri of ['/api/queue/join', '/api/queue/status', '/api/events/ev1', '/api/health']) {
      const r = (await handler(req('GET', uri))) as Req;
      expect(r.uri).toBe(uri.slice(4));
    }
  });

  it('404s anything outside /api', async () => {
    expect(((await handler(req('GET', '/admin'))) as Res).statusCode).toBe(404);
    expect(((await handler(req('GET', '/apix/holds'))) as Res).statusCode).toBe(404);
  });

  it('accepts a valid Lambda-issued token on protected routes', async () => {
    const r = (await handler(req('POST', '/api/holds', token(now() + 600)))) as Req;
    expect(r.uri).toBe('/holds');
  });

  it('rejects missing, forged, tampered and expired tokens on writes', async () => {
    const good = token(now() + 600);
    for (const t of [
      undefined,
      token(now() + 600, 'other-key'),
      good.replace('.u1.', '.u2.'),
      token(now() - 1),
      'garbage',
    ]) {
      const r = (await handler(req('POST', '/api/orders', t))) as Res;
      expect(r.statusCode).toBe(401);
      expect(JSON.parse(r.body!.data).error.code).toBe('ADMISSION_REQUIRED');
    }
  });

  it('GET order status allows a 1 h grace after expiry; writes do not', async () => {
    const expired = token(now() - 600);
    expect(((await handler(req('GET', '/api/orders/O1', expired))) as Req).uri).toBe('/orders/O1');
    expect(((await handler(req('POST', '/api/holds', expired))) as Res).statusCode).toBe(401);
    expect(
      ((await handler(req('GET', '/api/orders/O1', token(now() - 3700)))) as Res).statusCode,
    ).toBe(401);
  });

  it('fails closed when the key is not provisioned', async () => {
    const noKey = load(undefined);
    expect(((await noKey(req('POST', '/api/holds', token(now() + 600)))) as Res).statusCode).toBe(
      401,
    );
  });

  it('stays under the CloudFront Functions 10 KB code limit', () => {
    expect(Buffer.byteLength(src)).toBeLessThan(10_240);
  });
});
