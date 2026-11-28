/**
 * Cheap region kill (Sprint 5). Makes one region's backend stop doing anything, the way
 * a regional outage would look from the outside, and puts it back afterwards.
 *
 *   . .\scripts\aws-env.ps1                      (repo root, loads creds)
 *   pnpm --filter @seatlock/chaos kill-region --region ap-south-1            # kill
 *   pnpm --filter @seatlock/chaos kill-region --region ap-south-1 --restore  # undo
 *
 * Kill = for every `seatlock-<label>-*` function:
 *  1. reserved concurrency 0: no new invocation starts (API, workers, lease loop);
 *  2. an inline Deny on its role for DynamoDB, SQS and Step Functions, aimed at
 *     invocations that are ALREADY running (the lease loop runs ~55 s). Measured in drill 2:
 *     it did NOT reach the running lease invocation (45 s more renewals, 0 failures). What
 *     actually ends Mumbai's lease now is the lease loop's own serving-health probe
 *     (ADR-0014): the API is throttled, so the probe fails and renewals stop.
 * The Route 53 health check is NOT touched: /health starts failing on its own (throttled
 * Lambda), so the drill measures how fast DNS notices, not how fast we flipped a switch.
 *
 * Restore puts back the concurrency each function had (saved in chaos/results/) and
 * removes the Deny. The region then comes back FENCED (its slot is held by the peer)
 * until scripts/hand-back.ts returns the slot.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  DeleteRolePolicyCommand,
  IAMClient,
  NoSuchEntityException,
  PutRolePolicyCommand,
} from '@aws-sdk/client-iam';
import {
  DeleteFunctionConcurrencyCommand,
  GetFunctionConcurrencyCommand,
  LambdaClient,
  ListFunctionsCommand,
  PutFunctionConcurrencyCommand,
} from '@aws-sdk/client-lambda';

const { values } = parseArgs({
  options: {
    region: { type: 'string', default: 'ap-south-1' },
    restore: { type: 'boolean', default: false },
  },
});
const region = values.region!;
const label = { 'ap-south-1': 'mum', 'ap-south-2': 'hyd' }[region];
if (!label) throw new Error(`unknown region ${region}`);

const POLICY = 'seatlock-chaos-region-kill';
const stateDir = new URL('./results/', import.meta.url);
const stateFile = new URL(`kill-${label}.json`, stateDir);
const lambda = new LambdaClient({ region });
const iam = new IAMClient({ region: 'us-east-1' });
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

interface Fn {
  name: string;
  role: string;
  reserved: number | null;
}

async function regionFunctions(): Promise<Fn[]> {
  const out: Fn[] = [];
  let marker: string | undefined;
  do {
    const r = await lambda.send(new ListFunctionsCommand({ Marker: marker }));
    for (const f of r.Functions ?? []) {
      if (!f.FunctionName?.startsWith(`seatlock-${label}-`)) continue;
      const c = await lambda.send(
        new GetFunctionConcurrencyCommand({ FunctionName: f.FunctionName }),
      );
      out.push({
        name: f.FunctionName,
        role: f.Role!.split('/').pop()!,
        reserved: c.ReservedConcurrentExecutions ?? null,
      });
    }
    marker = r.NextMarker;
  } while (marker);
  return out;
}

const deny = JSON.stringify({
  Version: '2012-10-17',
  Statement: [
    {
      Sid: 'ChaosRegionKill',
      Effect: 'Deny',
      Action: ['dynamodb:*', 'sqs:*', 'states:*'],
      Resource: '*',
    },
  ],
});

if (!values.restore) {
  if (existsSync(stateFile))
    throw new Error(`${stateFile.pathname} exists: region already killed? Restore first.`);
  const fns = await regionFunctions();
  if (fns.length === 0) throw new Error(`no seatlock-${label}-* functions in ${region}`);
  mkdirSync(stateDir, { recursive: true });
  // Save BEFORE changing anything, so a half-done kill can always be restored.
  writeFileSync(stateFile, JSON.stringify({ region, killedAt: Date.now(), fns }, null, 2));
  const t0 = Date.now();
  await Promise.all(
    fns.map((f) =>
      lambda.send(
        new PutFunctionConcurrencyCommand({
          FunctionName: f.name,
          ReservedConcurrentExecutions: 0,
        }),
      ),
    ),
  );
  log('concurrency 0', { functions: fns.length, ms: Date.now() - t0 });
  const roles = [...new Set(fns.map((f) => f.role))];
  for (const role of roles)
    await iam.send(
      new PutRolePolicyCommand({ RoleName: role, PolicyName: POLICY, PolicyDocument: deny }),
    );
  log('KILLED', { region, functions: fns.map((f) => f.name), roles: roles.length });
} else {
  if (!existsSync(stateFile)) throw new Error(`no ${stateFile.pathname}: nothing to restore`);
  const state = JSON.parse(readFileSync(stateFile, 'utf8')) as { fns: Fn[] };
  for (const role of new Set(state.fns.map((f) => f.role)))
    await iam
      .send(new DeleteRolePolicyCommand({ RoleName: role, PolicyName: POLICY }))
      .catch((e: unknown) => {
        if (!(e instanceof NoSuchEntityException)) throw e;
      });
  await Promise.all(
    state.fns.map((f) =>
      f.reserved === null
        ? lambda.send(new DeleteFunctionConcurrencyCommand({ FunctionName: f.name }))
        : lambda.send(
            new PutFunctionConcurrencyCommand({
              FunctionName: f.name,
              ReservedConcurrentExecutions: f.reserved,
            }),
          ),
    ),
  );
  writeFileSync(
    new URL(`kill-${label}-restored-${Date.now()}.json`, stateDir),
    readFileSync(stateFile),
  );
  unlinkSync(stateFile);
  log('RESTORED', { region, functions: state.fns.length });
}
