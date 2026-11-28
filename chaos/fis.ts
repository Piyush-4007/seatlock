/**
 * Start the FIS "pause replication into Mumbai" experiment (Seatlock-Chaos stack) and
 * follow it to the end. Prints one JSON line per state change.
 *
 *   pnpm --filter @seatlock/chaos fis --region ap-south-1
 */
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  FisClient,
  GetExperimentCommand,
  ListExperimentTemplatesCommand,
  StartExperimentCommand,
} from '@aws-sdk/client-fis';

const { values } = parseArgs({
  options: {
    region: { type: 'string', default: 'ap-south-1' },
    name: { type: 'string', default: 'seatlock-mum-pause-replication' },
  },
});
const fis = new FisClient({ region: values.region });
const log = (msg: string, x: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...x }));

const templates =
  (await fis.send(new ListExperimentTemplatesCommand({}))).experimentTemplates ?? [];
const t = templates.find((x) => x.tags?.Name === values.name);
if (!t) throw new Error(`no FIS template tagged Name=${values.name}: deploy Seatlock-Chaos`);
const started = await fis.send(
  new StartExperimentCommand({ experimentTemplateId: t.id, clientToken: randomUUID() }),
);
const id = started.experiment!.id!;
log('FIS STARTED', { id, template: t.id });
let last = '';
for (;;) {
  const e = (await fis.send(new GetExperimentCommand({ id }))).experiment!;
  const actions = Object.fromEntries(
    Object.entries(e.actions ?? {}).map(([k, a]) => [k, a.state?.status]),
  );
  const now = `${e.state?.status}|${JSON.stringify(actions)}`;
  if (now !== last) {
    log('FIS STATE', { status: e.state?.status, reason: e.state?.reason, actions });
    last = now;
  }
  if (['completed', 'stopped', 'failed', 'cancelled'].includes(e.state?.status ?? '')) {
    log(`FIS ${String(e.state?.status).toUpperCase()}`, { reason: e.state?.reason });
    process.exit(e.state?.status === 'completed' ? 0 : 1);
  }
  await new Promise((r) => setTimeout(r, 2_000));
}
