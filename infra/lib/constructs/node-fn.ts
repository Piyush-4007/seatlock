import { Duration, Stack } from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export interface SeatlockFnProps {
  /** Path relative to the repo root, e.g. services/booking/src/handlers/api.ts */
  entry: string;
  functionName: string;
  /** Log group name, e.g. /seatlock/mum/api */
  logGroupName: string;
  timeout?: Duration;
  memorySize?: number;
  environment?: Record<string, string>;
  /** Construct id for the log group; keep stable for already-deployed functions. */
  logGroupId?: string;
}

/**
 * Every Seatlock Lambda: Node 24, ARM64, X-Ray, bundled with esbuild, its own
 * log group with 2-week retention, and the same documented cdk-nag exceptions.
 */
export function seatlockFunction(
  scope: Construct,
  id: string,
  props: SeatlockFnProps,
): NodejsFunction {
  const logGroup = new logs.LogGroup(scope, props.logGroupId ?? `${id}Logs`, {
    logGroupName: props.logGroupName,
    retention: logs.RetentionDays.TWO_WEEKS,
  });
  const fn = new NodejsFunction(scope, id, {
    functionName: props.functionName,
    entry: path.join(repoRoot, props.entry),
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: lambda.Architecture.ARM_64,
    memorySize: props.memorySize ?? 512,
    timeout: props.timeout ?? Duration.seconds(10),
    tracing: lambda.Tracing.ACTIVE,
    logGroup,
    projectRoot: repoRoot,
    depsLockFilePath: path.join(repoRoot, 'pnpm-lock.yaml'),
    bundling: { minify: true, sourceMap: true, target: 'node24', externalModules: ['@aws-sdk/*'] },
    environment: { NODE_OPTIONS: '--enable-source-maps', ...props.environment },
  });
  NagSuppressions.addResourceSuppressions(
    fn,
    [
      {
        id: 'AwsSolutions-IAM4',
        reason:
          "AWSLambdaBasicExecutionRole only grants writing this function's own CloudWatch logs.",
        appliesTo: [
          'Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole',
        ],
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'X-Ray PutTraceSegments/PutTelemetryRecords do not support resource-level permissions.',
        appliesTo: ['Resource::*'],
      },
      {
        id: 'AwsSolutions-L1',
        reason:
          'Pinned to Node.js 24 (mature LTS). Node.js 26 reached LTS in Oct 2026; move after it has been GA on Lambda in both regions for a while (ADR-0001).',
      },
    ],
    true,
  );
  void Stack.of(scope);
  return fn;
}

/** cdk-nag: grantRead on a secret imported by name uses the `-??????` suffix wildcard. */
export function suppressSecretSuffix(fn: Construct, secretNames: string[]) {
  NagSuppressions.addResourceSuppressions(
    fn,
    secretNames.map((n) => ({
      id: 'AwsSolutions-IAM5',
      reason: `Secrets Manager adds a random 6-char suffix to secret ARNs; access is scoped to ${n} only.`,
      appliesTo: [
        {
          regex: `/^Resource::arn:<AWS::Partition>:secretsmanager:.*:secret:${n.replace(/\//g, '\\/')}-\\?\\?\\?\\?\\?\\?$/g`,
        },
      ],
    })),
    true,
  );
}
