/**
 * Set or clear one region's drill knobs (services/booking/src/chaos.ts). Only has an effect
 * on a stack deployed with SEATLOCK_CHAOS=1; functions pick changes up within ~2 s.
 *
 *   pnpm --filter @seatlock/chaos set-chaos --region ap-south-1 --witness-blocked
 *   pnpm --filter @seatlock/chaos set-chaos --region ap-south-1 --clock-offset -30000
 *   pnpm --filter @seatlock/chaos set-chaos --region ap-south-1 --lease-clock-offset 30000
 *   pnpm --filter @seatlock/chaos set-chaos --region ap-south-1 --replication-lag 5000
 *   pnpm --filter @seatlock/chaos set-chaos --region ap-south-1 --clear
 *
 * Knobs given in one call replace the region's previous knobs (unset = 0 / off).
 */
import { parseArgs } from 'node:util';
import { DeleteCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { makeDocClient } from '@seatlock/shared/ddb';
import { TABLE_NAME } from '@seatlock/shared/table';

const { values } = parseArgs({
  options: {
    region: { type: 'string' },
    'witness-blocked': { type: 'boolean', default: false },
    'clock-offset': { type: 'string', default: '0' },
    'lease-clock-offset': { type: 'string', default: '0' },
    'replication-lag': { type: 'string', default: '0' },
    clear: { type: 'boolean', default: false },
  },
});
const region = values.region;
if (!region || !['ap-south-1', 'ap-south-2'].includes(region))
  throw new Error('--region ap-south-1|ap-south-2 required');
// Write into the region's own replica: that's what its functions read.
const ddb = makeDocClient({ region });
const Key = { pk: `CHAOS#${region}`, sk: 'META' };
const at = new Date().toISOString();

if (values.clear) {
  await ddb.send(new DeleteCommand({ TableName: TABLE_NAME, Key }));
  console.log(JSON.stringify({ at, msg: 'CHAOS CLEARED', region }));
} else {
  const knobs = {
    witness_blocked: values['witness-blocked'],
    clock_offset_ms: Number(values['clock-offset']),
    lease_clock_offset_ms: Number(values['lease-clock-offset']),
    replication_lag_ms: Number(values['replication-lag']),
  };
  for (const [k, v] of Object.entries(knobs))
    if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`${k} is not a number`);
  await ddb.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: { ...Key, type: 'CHAOS', ...knobs, set_at: at },
    }),
  );
  console.log(JSON.stringify({ at, msg: 'CHAOS SET', region, ...knobs }));
}
