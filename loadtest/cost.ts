/**
 * Cost per 1M bookings for one benchmark run, from MEASURED usage (CloudWatch) x list price.
 * Cost Explorer lags ~24 h and can't isolate a 30 s run; this can.
 *
 *   pnpm --filter @seatlock/loadtest exec tsx cost.ts --dir results/<runId> --design B4
 *
 * Counts, over the run window (+2 min for confirms and replication to finish), in every
 * region the design uses:
 *   DynamoDB consumed write + read capacity (all tables of the design; replicated writes
 *   show up in the receiving region), API Gateway requests, Lambda requests + GB-seconds.
 * Left out: the mock payment gateway (stands in for a real PSP, whose cost is its fee), SQS
 * and Step Functions (cents per million), and fixed costs (lease loops, Route 53, logs).
 */
import { CloudWatchClient, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

/** USD, Asia Pacific (Mumbai) list prices, Nov 2026 (DynamoDB after the Nov 2024 cut). */
export const PRICE = {
  ddbWritePerM: 0.71, // write request unit (replicated writes priced the same since Nov 2024)
  ddbReadPerM: 0.1425,
  apiPerM: 1.0, // HTTP API, first 300M requests
  lambdaReqPerM: 0.2,
  lambdaGbSecond: 0.0000133334, // Arm
};

const { values: v } = parseArgs({
  options: { dir: { type: 'string' }, design: { type: 'string' } },
});
if (!v.dir || !v.design) throw new Error('--dir and --design required');
const dir = path.resolve(v.dir);
const design = v.design;
const check = JSON.parse(readFileSync(path.join(dir, 'report.json'), 'utf8')) as {
  window: { start: string; seconds: number };
  funnel: { confirmed: number };
};
// CloudWatch sums per minute: from the start of the run's first minute to 2 min after it
// ends (confirms + replication finish in seconds). bench.ps1 leaves >= 3 min between runs so
// the windows never overlap (29 Nov: 20 s gaps made each run count its neighbours too).
const t0 = new Date(Math.floor(Date.parse(check.window.start) / 60_000) * 60_000);
const t1 = new Date(Date.parse(check.window.start) + (check.window.seconds + 120) * 1000);

const B3 = design === 'B3';
const regions = B3 ? ['ap-south-1', 'ap-southeast-1'] : ['ap-south-1', 'ap-south-2'];
const table = B3 ? 'seatlock-b3' : 'seatlock';
// All B3 functions/APIs run in Mumbai (b3-stack.ts); the others have one set per region.
const fnRegions: [string, string[]][] = B3
  ? [['ap-south-1', ['seatlock-b3-mum', 'seatlock-b3-sin']]]
  : [
      // Per-booking functions only; the lease loop and sweeper are fixed costs (see above).
      ['ap-south-1', ['api', 'webhook-worker'].map((f) => `seatlock-mum-${f}`)],
      ['ap-south-2', ['api', 'webhook-worker'].map((f) => `seatlock-hyd-${f}`)],
    ];
const apis: [string, string][] = B3
  ? [
      ['ap-south-1', 'seatlock-b3-mum'],
      ['ap-south-1', 'seatlock-b3-sin'],
    ]
  : [
      ['ap-south-1', 'seatlock-mum'],
      ['ap-south-2', 'seatlock-hyd'],
    ];

async function sum(
  region: string,
  ns: string,
  metric: string,
  dims: { Name: string; Value: string }[],
): Promise<number> {
  const cw = new CloudWatchClient({ region });
  const r = await cw.send(
    new GetMetricStatisticsCommand({
      Namespace: ns,
      MetricName: metric,
      Dimensions: dims,
      StartTime: t0,
      EndTime: t1,
      Period: 60,
      Statistics: ['Sum'],
    }),
  );
  return (r.Datapoints ?? []).reduce((s, d) => s + (d.Sum ?? 0), 0);
}

let wcu = 0;
let rcu = 0;
for (const r of regions) {
  wcu += await sum(r, 'AWS/DynamoDB', 'ConsumedWriteCapacityUnits', [
    { Name: 'TableName', Value: table },
  ]);
  rcu += await sum(r, 'AWS/DynamoDB', 'ConsumedReadCapacityUnits', [
    { Name: 'TableName', Value: table },
  ]);
}
let invocations = 0;
let durationMs = 0;
for (const [r, fns] of fnRegions)
  for (const f of fns) {
    invocations += await sum(r, 'AWS/Lambda', 'Invocations', [{ Name: 'FunctionName', Value: f }]);
    durationMs += await sum(r, 'AWS/Lambda', 'Duration', [{ Name: 'FunctionName', Value: f }]);
  }
// HTTP APIs report Count by ApiId; look the ids up by name.
const { ApiGatewayV2Client, GetApisCommand } = await import('@aws-sdk/client-apigatewayv2');
let apiRequests = 0;
for (const [r, name] of apis) {
  const all =
    (await new ApiGatewayV2Client({ region: r }).send(new GetApisCommand({}))).Items ?? [];
  const id = all.find((a) => a.Name === name)?.ApiId;
  if (id) apiRequests += await sum(r, 'AWS/ApiGateway', 'Count', [{ Name: 'ApiId', Value: id }]);
}

const gbSeconds = (durationMs / 1000) * 0.5; // every function has 512 MB
const usd = {
  dynamodb: (wcu * PRICE.ddbWritePerM + rcu * PRICE.ddbReadPerM) / 1e6,
  apiGateway: (apiRequests * PRICE.apiPerM) / 1e6,
  lambda: (invocations * PRICE.lambdaReqPerM) / 1e6 + gbSeconds * PRICE.lambdaGbSecond,
};
const total = usd.dynamodb + usd.apiGateway + usd.lambda;
const n = check.funnel.confirmed;
const per1M = (x: number) => Math.round((x / n) * 1e6 * 100) / 100;
const out = {
  design,
  run: path.basename(dir),
  tickets: n,
  usage: {
    writeUnits: Math.round(wcu),
    readUnits: Math.round(rcu),
    apiRequests,
    lambdaInvocations: invocations,
    lambdaGbSeconds: Math.round(gbSeconds),
  },
  perTicket: {
    writeUnits: +(wcu / n).toFixed(1),
    readUnits: +(rcu / n).toFixed(1),
    apiRequests: +(apiRequests / n).toFixed(1),
  },
  usdPer1MBookings: {
    dynamodb: per1M(usd.dynamodb),
    apiGateway: per1M(usd.apiGateway),
    lambda: per1M(usd.lambda),
    total: per1M(total),
  },
  prices: PRICE,
};
writeFileSync(path.join(dir, 'cost.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
