import { AppError } from '@seatlock/shared/errors';
import type { Intent, Refund } from '@seatlock/shared/gateway-types';

/** What booking needs from a payment gateway. Tests use an in-memory fake. */
export interface PaymentGateway {
  createIntent(
    input: { orderId: string; amount: number; currency: string; webhookUrl: string },
    idempotencyKey: string,
  ): Promise<Intent>;
  getIntent(intentId: string): Promise<Intent>;
  /** Throws AppError 409 ALREADY_CAPTURED (details = the intent) if it was paid. */
  cancelIntent(intentId: string): Promise<Intent>;
  refund(intentId: string, idempotencyKey: string): Promise<Refund>;
  getRefund(refundId: string): Promise<Refund>;
  listPayments(fromMs: number, toMs: number): Promise<Intent[]>;
}

/** HTTP client for the mock gateway (same shape a Razorpay adapter would have). */
export function httpGateway(baseUrl: string, apiKey: () => Promise<string>): PaymentGateway {
  const base = baseUrl.replace(/\/$/, '');
  async function call<T>(method: string, path: string, body?: unknown, idem?: string): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-api-key': await apiKey(),
        ...(idem ? { 'idempotency-key': idem } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(8_000),
    });
    const json = (await res.json().catch(() => ({}))) as {
      error?: { code: string; message: string; details?: unknown };
    };
    if (!res.ok) {
      const e = json.error;
      throw new AppError(
        res.status,
        e?.code ?? 'GATEWAY_ERROR',
        e?.message ?? `gateway ${res.status}`,
        e?.details,
        res.status >= 500 || res.status === 429,
      );
    }
    return json as T;
  }
  return {
    createIntent: (input, key) => call('POST', '/v1/intents', input, key),
    getIntent: (id) => call('GET', `/v1/intents/${id}`),
    cancelIntent: (id) => call('POST', `/v1/intents/${id}/cancel`, {}),
    refund: (intentId, key) => call('POST', '/v1/refunds', { intentId }, key),
    getRefund: (id) => call('GET', `/v1/refunds/${id}`),
    listPayments: async (from, to) =>
      (await call<{ payments: Intent[] }>('GET', `/v1/payments?from=${from}&to=${to}`)).payments,
  };
}
