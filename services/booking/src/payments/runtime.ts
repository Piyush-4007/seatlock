import { SFNClient, StartExecutionCommand } from '@aws-sdk/client-sfn';
import { createHash } from 'node:crypto';
import { makeDocClient } from '@seatlock/shared/ddb';
import { gatewayKeys, getSecret } from '@seatlock/shared/secrets';
import { deriveKey } from '@seatlock/shared/webhook';
import { CHAOS_ENABLED, chaos, regionNow } from '../chaos.js';
import { holdsSlot } from '../escrow/lease.js';
import { httpGateway } from './gateway-client.js';
import { settleBeforeRelease, type PaymentDeps, type RefundRequest } from './orders.js';

const sfn = new SFNClient({});

/** Execution name is a pure function of (order, intent): starting twice is a no-op. */
export function refundExecutionName(r: Pick<RefundRequest, 'orderId' | 'intentId'>): string {
  const h = createHash('sha256').update(`${r.orderId}:${r.intentId}`).digest('hex').slice(0, 16);
  return `refund-${r.orderId.slice(0, 40)}-${h}`;
}

/** Production wiring from Lambda environment variables. */
export function paymentDepsFromEnv(webhookUrl = process.env.WEBHOOK_URL ?? ''): PaymentDeps {
  const gatewaySecret = process.env.GATEWAY_SECRET_ID ?? 'seatlock/mockgw';
  const ticketSecret = process.env.TICKET_SECRET_ID ?? 'seatlock/tickets';
  const stateMachineArn = process.env.REFUND_STATE_MACHINE_ARN;
  const deps: PaymentDeps = {
    ddb: makeDocClient({ region: process.env.AWS_REGION }),
    table: process.env.TABLE_NAME ?? 'seatlock',
    region: process.env.AWS_REGION ?? 'ap-south-1',
    now: CHAOS_ENABLED ? regionNow : () => Date.now(),
    holdTtlMs: Number(process.env.HOLD_TTL_SECONDS ?? '300') * 1000,
    gateway: httpGateway(
      process.env.GATEWAY_URL ?? '',
      async () => (await gatewayKeys(gatewaySecret)).apiKey,
    ),
    ticketKey: async () => deriveKey(await getSecret(ticketSecret), 'ticket-signing'),
    webhookUrl,
    startRefund: async (r) => {
      if (!stateMachineArn) throw new Error('REFUND_STATE_MACHINE_ARN not set');
      try {
        await sfn.send(
          new StartExecutionCommand({
            stateMachineArn,
            name: refundExecutionName(r),
            input: JSON.stringify(r),
          }),
        );
      } catch (err) {
        // Same name already ran (closed executions keep their name for 90 days): the refund is in hand.
        if ((err as { name?: string }).name !== 'ExecutionAlreadyExists') throw err;
      }
    },
  };
  if (process.env.MULTI_REGION === 'true') {
    // Escrow (Sprint 4): fenced seat writes + replicate-before-confirm against the peer.
    const peerRegion = process.env.PEER_REGION!;
    const witness = makeDocClient({ region: process.env.WITNESS_REGION ?? 'ap-southeast-1' });
    const witnessTable = process.env.WITNESS_TABLE ?? 'seatlock-witness';
    deps.fencing = true;
    deps.fenceCacheMs = 1_000;
    deps.peer = {
      region: peerRegion,
      ddb: makeDocClient({ region: peerRegion }),
      heldByMe: () => holdsSlot({ witness, witnessTable, region: deps.region }, peerRegion),
      ownSlotMine: () => holdsSlot({ witness, witnessTable, region: deps.region }, deps.region),
    };
  }
  if (CHAOS_ENABLED) deps.simulatedReplicationLagMs = () => chaos().replicationLagMs;
  deps.beforeRelease = (hold) => settleBeforeRelease(deps, hold);
  return deps;
}
