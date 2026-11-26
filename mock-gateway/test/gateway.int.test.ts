import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { beforeAll, describe, expect, it } from 'vitest';
import { makeDocClient, type Doc } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import { localTableInput } from '@seatlock/shared/table';
import { SIGNATURE_HEADER, signWebhook, verifyWebhook } from '@seatlock/shared/webhook';
import * as gw from '../src/gateway.js';

const ENDPOINT = process.env.DDB_ENDPOINT;
const suite = ENDPOINT ? describe : describe.skip;

suite('mock gateway on DynamoDB Local', () => {
  let ddb: Doc;
  let table: string;
  let n = 0;
  beforeAll(async () => {
    table = `mockgw_test_${process.pid}_${Math.random().toString(36).slice(2, 7)}`;
    await new DynamoDBClient({
      endpoint: ENDPOINT,
      region: 'local',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }).send(new CreateTableCommand(localTableInput(table)));
    ddb = makeDocClient({ endpoint: ENDPOINT! });
  });

  function world(random = () => 0.5) {
    const outbox: gw.Delivery[] = [];
    const g: gw.GatewayDeps = {
      ddb,
      table,
      now: () => Date.now(),
      random,
      enqueue: async (d) => void outbox.push(...d),
    };
    return { g, outbox };
  }
  const intent = async (g: gw.GatewayDeps) =>
    gw.createIntent(
      g,
      { orderId: `o${++n}`, amount: 100_000, currency: 'INR', webhookUrl: 'https://m.test/wh' },
      `key-${n}-${Date.now()}`,
    );

  it('createIntent is idempotent on the key and rejects reuse with other params', async () => {
    const { g } = world();
    const a = await gw.createIntent(
      g,
      { orderId: 'oA', amount: 500, currency: 'INR', webhookUrl: 'https://m.test/wh' },
      'same-key-1',
    );
    const b = await gw.createIntent(
      g,
      { orderId: 'oA', amount: 500, currency: 'INR', webhookUrl: 'https://m.test/wh' },
      'same-key-1',
    );
    expect(b.id).toBe(a.id);
    const err = await gw
      .createIntent(
        g,
        { orderId: 'oA', amount: 999, currency: 'INR', webhookUrl: 'https://m.test/wh' },
        'same-key-1',
      )
      .catch((e: unknown) => e);
    expect((err as AppError).code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('pay captures exactly once even when called repeatedly or concurrently', async () => {
    const { g, outbox } = world();
    const i = await intent(g);
    await Promise.all([1, 2, 3, 4, 5].map(() => gw.pay(g, i.id, i.clientSecret)));
    expect((await gw.getIntent(g, i.id)).status).toBe('CAPTURED');
    expect(outbox.filter((d) => d.event.type === 'payment.captured')).toHaveLength(1);
  });

  it('a wrong client secret cannot pay', async () => {
    const { g } = world();
    const i = await intent(g);
    expect(
      ((await gw.pay(g, i.id, 'nope_secret_123').catch((e: unknown) => e)) as AppError).status,
    ).toBe(404);
  });

  it('cancel beats a later pay; a captured intent cannot be cancelled', async () => {
    const { g } = world();
    const a = await intent(g);
    await gw.cancelIntent(g, a.id);
    expect(
      ((await gw.pay(g, a.id, a.clientSecret).catch((e: unknown) => e)) as AppError).code,
    ).toBe('INTENT_CANCELLED');
    const b = await intent(g);
    await gw.pay(g, b.id, b.clientSecret);
    const err = (await gw.cancelIntent(g, b.id).catch((e: unknown) => e)) as AppError;
    expect(err.code).toBe('ALREADY_CAPTURED');
    expect((err.details as { status: string }).status).toBe('CAPTURED');
  });

  it('refund is idempotent per key and only for captured intents', async () => {
    const { g, outbox } = world();
    const i = await intent(g);
    expect(
      ((await gw.createRefund(g, i.id, 'rk-x1').catch((e: unknown) => e)) as AppError).code,
    ).toBe('NOT_CAPTURED');
    await gw.pay(g, i.id, i.clientSecret);
    const r1 = await gw.createRefund(g, i.id, `rk-${i.id}`);
    const r2 = await gw.createRefund(g, i.id, `rk-${i.id}`);
    expect(r2.id).toBe(r1.id);
    expect((await gw.getIntent(g, i.id)).status).toBe('REFUNDED');
    expect(outbox.filter((d) => d.event.type === 'refund.processed')).toHaveLength(1);
    expect(
      ((await gw.createRefund(g, i.id, 'other-key-1').catch((e: unknown) => e)) as AppError).code,
    ).toBe('ALREADY_REFUNDED');
  });

  it('fault switches: duplicates (same and new ids), delay, reorder window, drop', async () => {
    const { g, outbox } = world(() => 0.99);
    await gw.setFaults(g, {
      duplicateCopies: 2,
      duplicateNewIds: false,
      webhookDelaySeconds: 3,
      reorderWindowSeconds: 10,
    });
    const i = await intent(g);
    await gw.pay(g, i.id, i.clientSecret);
    expect(outbox).toHaveLength(3);
    expect(new Set(outbox.map((d) => d.event.id)).size).toBe(1);
    expect(outbox.every((d) => d.delaySeconds >= 3 && d.delaySeconds <= 13)).toBe(true);

    outbox.length = 0;
    await gw.setFaults(g, { duplicateCopies: 2, duplicateNewIds: true });
    const j = await intent(g);
    await gw.pay(g, j.id, j.clientSecret);
    expect(new Set(outbox.map((d) => d.event.id)).size).toBe(3);

    outbox.length = 0;
    const dropAll = world(() => 0); // random 0 < dropRate 1 -> dropped
    await gw.setFaults(g, { dropRate: 1 });
    const k = await intent(dropAll.g);
    await gw.pay(dropAll.g, k.id, k.clientSecret);
    expect(dropAll.outbox).toHaveLength(0);
    expect((await gw.getIntent(g, k.id)).status).toBe('CAPTURED'); // money moved, nobody told: sweeper must find it
    await gw.setFaults(g, {});
  });

  it('payTimeout fault: capture happens, but the caller sees a 504', async () => {
    const { g } = world(() => 0);
    await gw.setFaults(g, { payTimeoutRate: 1 });
    const i = await intent(g);
    expect(
      ((await gw.pay(g, i.id, i.clientSecret).catch((e: unknown) => e)) as AppError).status,
    ).toBe(504);
    expect((await gw.getIntent(g, i.id)).status).toBe('CAPTURED');
    await gw.setFaults(g, {});
  });

  it('webhook signatures verify, and reject tampering and stale timestamps', () => {
    const body = JSON.stringify({ id: 'evt_1', type: 'payment.captured' });
    const now = 1_800_000_000;
    const sig = signWebhook('s3cret', body, now);
    expect(SIGNATURE_HEADER).toBe('x-mockgw-signature');
    expect(verifyWebhook('s3cret', body, sig, now)).toBe(true);
    expect(verifyWebhook('s3cret', body + ' ', sig, now)).toBe(false);
    expect(verifyWebhook('wrong', body, sig, now)).toBe(false);
    expect(verifyWebhook('s3cret', body, sig, now + 301)).toBe(false);
    expect(verifyWebhook('s3cret', body, undefined, now)).toBe(false);
  });
});
