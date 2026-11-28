/**
 * Return a region's slot after a takeover (design §5.5, ADR-0012). Run by the operator
 * once the home region is healthy again; safe to re-run at any point.
 *
 *   . .\scripts\aws-env.ps1          (from the repo root, loads creds)
 *   pnpm --filter @seatlock/booking hand-back --home ap-south-1 --holder ap-south-2
 *
 * Loops: return the blocks, wait until the home replica has every ownership and seat
 * item for them, then give the witness slot back. Gives up after --timeout seconds.
 */
import { parseArgs } from 'node:util';
import { makeDocClient } from '@seatlock/shared/ddb';
import { TABLE_NAME } from '@seatlock/shared/table';
import { handBack } from '../src/escrow/handback.js';

const { values } = parseArgs({
  options: {
    home: { type: 'string' },
    holder: { type: 'string' },
    'witness-region': { type: 'string', default: 'ap-southeast-1' },
    'witness-table': { type: 'string', default: 'seatlock-witness' },
    table: { type: 'string', default: TABLE_NAME },
    timeout: { type: 'string', default: '180' },
  },
});
const home = values.home;
const holder = values.holder;
if (!home || !holder || home === holder)
  throw new Error('--home and --holder (different) required');

const deps = {
  ddb: makeDocClient({ region: holder }),
  peerDdb: makeDocClient({ region: home }),
  table: values.table!,
  witness: makeDocClient({ region: values['witness-region'] }),
  witnessTable: values['witness-table']!,
  region: holder,
  peerRegion: home,
  now: () => Date.now(),
};

const deadline = Date.now() + Number(values.timeout) * 1000;
for (;;) {
  const r = await handBack(deps, home);
  console.log(JSON.stringify({ at: new Date().toISOString().slice(11, 19), ...r }));
  if (r.phase === 'DONE') break;
  if (r.phase === 'NOT_HOLDER') {
    console.error(`${holder} does not hold ${home}'s slot (holder: ${r.holder ?? 'changed'}).`);
    process.exit(r.holder === home ? 0 : 1);
  }
  if (Date.now() > deadline) {
    console.error('Timed out waiting for replication; the blocks are returned, the slot is not.');
    process.exit(2);
  }
  await new Promise((res) => setTimeout(res, 2_000));
}
