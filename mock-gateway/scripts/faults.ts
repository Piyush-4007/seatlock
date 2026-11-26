/**
 * Flip the mock gateway's fault switches.
 *
 *   . .\scripts\aws-env.ps1     (repo root; needs secretsmanager:GetSecretValue)
 *   pnpm --filter @seatlock/mock-gateway faults --url <gateway-url> --preset chaos
 *   pnpm --filter @seatlock/mock-gateway faults --url <gateway-url> --set '{"dropRate":0.1}'
 *   pnpm --filter @seatlock/mock-gateway faults --url <gateway-url> --preset off
 */
import { parseArgs } from 'node:util';
import { NO_FAULTS, type Faults } from '@seatlock/shared/gateway-types';
import { gatewayKeys } from '@seatlock/shared/secrets';

export const PRESETS: Record<string, Partial<Faults>> = {
  off: NO_FAULTS,
  /** The Sprint 2 "done when" mix: every webhook pathology at once. */
  chaos: {
    webhookDelaySeconds: 2,
    reorderWindowSeconds: 20,
    duplicateCopies: 2,
    duplicateNewIds: true,
    dropRate: 0.1,
    failPaymentRate: 0.1,
    payTimeoutRate: 0.1,
  },
};

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    preset: { type: 'string' },
    set: { type: 'string' },
    secret: { type: 'string', default: 'seatlock/mockgw' },
  },
});
if (!values.url) throw new Error('--url required');
const body = values.set
  ? (JSON.parse(values.set) as Partial<Faults>)
  : PRESETS[values.preset ?? 'off'];
if (!body) throw new Error(`unknown preset ${values.preset}`);
const { apiKey } = await gatewayKeys(values.secret!);
const res = await fetch(`${values.url.replace(/\/$/, '')}/v1/admin/faults`, {
  method: 'PUT',
  headers: { 'content-type': 'application/json', 'x-api-key': apiKey },
  body: JSON.stringify(body),
});
console.log(res.status, await res.text());
