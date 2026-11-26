/** Wire types shared by the mock gateway and its merchant client (booking). */

export type IntentStatus = 'REQUIRES_PAYMENT' | 'CAPTURED' | 'CANCELLED' | 'REFUNDED';

export interface Intent {
  id: string;
  orderId: string;
  amount: number;
  currency: string;
  status: IntentStatus;
  clientSecret: string;
  createdAt: number;
  capturedAt?: number;
  refundId?: string;
}

export interface Refund {
  id: string;
  intentId: string;
  orderId: string;
  amount: number;
  status: 'PROCESSED';
  createdAt: number;
}

export type WebhookType = 'payment.captured' | 'payment.failed' | 'refund.processed';

export interface WebhookEvent {
  /** Unique per logical event; redeliveries of the same event reuse it. */
  id: string;
  type: WebhookType;
  created: number;
  data: { intentId: string; orderId: string; amount: number; currency: string; refundId?: string };
}

/** Fault switches (docs/design.md, Sprint 2). All default to "off". */
export interface Faults {
  /** Base delay before every webhook delivery, seconds (0-900). */
  webhookDelaySeconds: number;
  /** Extra random delay 0..N seconds per copy, so copies arrive out of order. */
  reorderWindowSeconds: number;
  /** Extra copies of each webhook (0-5). */
  duplicateCopies: number;
  /** Duplicates get fresh event ids (a misbehaving gateway), defeating id-based dedupe. */
  duplicateNewIds: boolean;
  /** Probability a webhook is never delivered. */
  dropRate: number;
  /** Probability a pay attempt is declined (payment.failed, intent stays payable). */
  failPaymentRate: number;
  /** Probability pay captures but then returns 504 (lost response after the side effect). */
  payTimeoutRate: number;
}

export const NO_FAULTS: Faults = {
  webhookDelaySeconds: 0,
  reorderWindowSeconds: 0,
  duplicateCopies: 0,
  duplicateNewIds: false,
  dropRate: 0,
  failPaymentRate: 0,
  payTimeoutRate: 0,
};
