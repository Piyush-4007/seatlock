/**
 * Drives one load-test run on the k6 spot runners (Seatlock-LoadRunners stack).
 *
 *   . .\scripts\aws-env.ps1
 *   pnpm --filter @seatlock/loadtest run -- --label spikeA --event <id> --blocks 200 --block-size 50 \
 *        --join-rate 2000 --buyer-rate 300 --ramp 10s --hold-for 30s
 *
 * Rates are TOTALS; each runner gets rate / runners. Results land in
 * s3://<results>/runs/<runId>/ and loadtest/results/<runId>/, then check.ts runs.
 */
import { DescribeInstancesCommand, EC2Client } from '@aws-sdk/client-ec2';
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  DescribeInstanceInformationCommand,
  GetCommandInvocationCommand,
  SendCommandCommand,
  SSMClient,
} from '@aws-sdk/client-ssm';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { spawnSync } from 'node:child_process';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { makeDocClient } from '@seatlock/shared/ddb';
import { META, eventPk } from '@seatlock/shared/keys';

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: v } = parseArgs({
  options: {
    label: { type: 'string', default: 'spike' },
    event: { type: 'string' },
    'join-event': { type: 'string' },
    /** Set the buyer event's sale to open N seconds after k6 starts (real on-sale moment). */
    'open-sale': { type: 'string' },
    blocks: { type: 'string', default: '200' },
    'block-size': { type: 'string', default: '50' },
    'join-rate': { type: 'string', default: '0' },
    'buyer-rate': { type: 'string', default: '0' },
    ramp: { type: 'string', default: '10s' },
    'hold-for': { type: 'string', default: '20s' },
    region: { type: 'string', default: 'ap-south-1' },
    bucket: { type: 'string', default: 'seatlock-results-228873781549' },
    base: { type: 'string' },
    /** Comma-separated bases (e.g. both regional APIs) instead of one --base. */
    bases: { type: 'string' },
    mode: { type: 'string', default: 'SEATED' },
    gw: { type: 'string' },
    /** k6 script to run (baseline B3 uses k6/b3.js) and the checker to run after. */
    script: { type: 'string', default: 'k6/spike.js' },
    checker: { type: 'string', default: 'check.ts' },
    /** Clients switch to the other base on no answer / 5xx (region-kill drills). */
    failover: { type: 'boolean', default: false },
  },
});
if (!v.event || !(v.base || v.bases) || !v.gw)
  throw new Error('--event, --base (https://<cf>/api), --gw required');
const region = v.region!;
const bucket = v.bucket!;
const runId = `${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-${v.label}`;
const ec2 = new EC2Client({ region });
const ssm = new SSMClient({ region });
const s3 = new S3Client({ region });
const log = (msg: string, x: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ at: new Date().toISOString().slice(11, 19), msg, ...x }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 1. runners
const res = await ec2.send(
  new DescribeInstancesCommand({
    Filters: [
      { Name: 'tag:seatlock-role', Values: ['k6-runner'] },
      { Name: 'instance-state-name', Values: ['running'] },
    ],
  }),
);
const ids = (res.Reservations ?? []).flatMap((r) => r.Instances ?? []).map((i) => i.InstanceId!);
if (ids.length === 0) throw new Error('no running k6 runners: deploy Seatlock-LoadRunners first');
for (let i = 0; ; i++) {
  const info = await ssm.send(
    new DescribeInstanceInformationCommand({ Filters: [{ Key: 'InstanceIds', Values: ids }] }),
  );
  const online = (info.InstanceInformationList ?? []).filter(
    (x) => x.PingStatus === 'Online',
  ).length;
  if (online === ids.length) break;
  if (i > 60) throw new Error(`only ${online}/${ids.length} runners online in SSM`);
  log('waiting for SSM', { online, of: ids.length });
  await sleep(5_000);
}
log('runners ready', { runners: ids.length, runId });

// 2. script
const prefix = `runs/${runId}`;
await s3.send(
  new PutObjectCommand({
    Bucket: bucket,
    Key: `${prefix}/spike.js`,
    Body: readFileSync(path.join(here, v.script!)), // stored as spike.js: the runner command is fixed
  }),
);
const meta = { runId, ...v, runners: ids.length, startedAt: Date.now() };
await s3.send(
  new PutObjectCommand({
    Bucket: bucket,
    Key: `${prefix}/meta.json`,
    Body: JSON.stringify(meta, null, 2),
  }),
);

// 2b. the on-sale moment: admission starts N s after k6 starts
if (v['open-sale'] !== undefined) {
  const openAt = Date.now() + 20_000 + Number(v['open-sale']) * 1000; // ~20 s for SSM to start k6
  await makeDocClient({ region }).send(
    new UpdateCommand({
      TableName: 'seatlock',
      Key: { pk: eventPk(v.event!), sk: META },
      UpdateExpression: 'SET sale_open_at = :t',
      ExpressionAttributeValues: { ':t': openAt },
    }),
  );
  log('sale opens at', { openAt: new Date(openAt).toISOString() });
}

// 3. run k6 on every runner (same command, per-runner share of the rate)
const share = (rate: string) => String(Math.max(0, Math.round(Number(rate) / ids.length)));
const send = await ssm.send(
  new SendCommandCommand({
    InstanceIds: ids,
    DocumentName: 'AWS-RunShellScript',
    TimeoutSeconds: 600,
    Comment: `seatlock ${runId}`,
    Parameters: {
      executionTimeout: ['3600'],
      commands: [
        'set -eu',
        'for i in $(seq 1 60); do [ -f /var/run/k6-ready ] && break; sleep 5; done',
        'mkdir -p /tmp/k6 && rm -f /tmp/k6/*',
        `aws s3 cp s3://${bucket}/${prefix}/spike.js /tmp/k6/spike.js --region ${region}`,
        'ulimit -n 1048576',
        'IID=$(cat /var/lib/cloud/data/instance-id)',
        [
          'k6 run --quiet --no-color --log-format raw --console-output /tmp/k6/ops.jsonl',
          `-e MODE=${v.mode} -e BASES=${v.bases ?? v.base} -e GW=${v.gw} -e EVENT=${v.event} -e JOIN_EVENT=${v['join-event'] ?? v.event}`,
          `-e BLOCKS=${v.blocks} -e BLOCK_SIZE=${v['block-size']}`,
          `-e JOIN_RATE=${share(v['join-rate']!)} -e BUYER_RATE=${share(v['buyer-rate']!)}`,
          `-e RAMP=${v.ramp} -e HOLD_FOR=${v['hold-for']} -e RUNNER=$IID -e FAILOVER=${v.failover ? 1 : 0}`,
          '/tmp/k6/spike.js > /tmp/k6/stdout.txt 2>&1 || true',
        ].join(' '),
        'gzip -f /tmp/k6/ops.jsonl',
        `aws s3 cp /tmp/k6/ s3://${bucket}/${prefix}/$IID/ --recursive --region ${region}`,
      ],
    },
  }),
);
const commandId = send.Command!.CommandId!;
log('k6 started', {
  commandId,
  perRunner: { join: share(v['join-rate']!), buyer: share(v['buyer-rate']!) },
});

// 4. wait
for (;;) {
  await sleep(15_000);
  const st = await Promise.all(
    ids.map((id) =>
      ssm
        .send(new GetCommandInvocationCommand({ CommandId: commandId, InstanceId: id }))
        .then((r) => r.Status!)
        .catch(() => 'Pending'),
    ),
  );
  log('k6 running', { status: st });
  if (st.every((s) => ['Success', 'Failed', 'Cancelled', 'TimedOut'].includes(s))) {
    if (st.some((s) => s !== 'Success'))
      log('WARNING: some runners did not succeed', { status: st });
    break;
  }
}

// 5. download
const outDir = path.join(here, 'results', runId);
mkdirSync(outDir, { recursive: true });
const listed = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${prefix}/` }));
for (const o of listed.Contents ?? []) {
  const rel = o.Key!.slice(prefix.length + 1);
  const dest = path.join(outDir, rel);
  mkdirSync(path.dirname(dest), { recursive: true });
  const obj = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: o.Key! }));
  writeFileSync(dest, Buffer.from(await obj.Body!.transformToByteArray()));
}
log('downloaded', { dir: outDir, files: listed.KeyCount });

// 6. check
const check = spawnSync(
  process.execPath,
  [
    path.join(here, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    path.join(here, v.checker!),
    '--dir',
    outDir,
    '--event',
    v.event!,
    '--region',
    region,
  ],
  { stdio: 'inherit' }, // no shell: paths with spaces are passed as-is
);
process.exit(check.status ?? 1);
