import { CfnOutput, Duration, Stack } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as targets from 'aws-cdk-lib/aws-scheduler-targets';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { NagSuppressions } from 'cdk-nag';
import { Construct } from 'constructs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, regionLabel } from '../config.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const entry = (p: string) => path.join(repoRoot, 'services/booking/src', p);

export interface BookingServiceProps {
  version: string;
  holdTtlSeconds: number;
  /** Per-region API throttle: keeps an open Sprint 1 API from running up a bill. */
  throttle: { rateLimit: number; burstLimit: number };
}

/**
 * Sprint 1 booking service for one region: HTTP API (holds), the expiry
 * sweeper on a 1-minute schedule, and least-privilege roles for both.
 */
export class BookingService extends Construct {
  public readonly api: apigw.HttpApi;

  constructor(scope: Construct, id: string, props: BookingServiceProps) {
    super(scope, id);
    const stack = Stack.of(this);
    const label = regionLabel(stack.region);
    const tableArn = `arn:aws:dynamodb:${stack.region}:${stack.account}:table/${config.tableName}`;

    const fnDefaults = {
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      tracing: lambda.Tracing.ACTIVE,
      projectRoot: repoRoot,
      depsLockFilePath: path.join(repoRoot, 'pnpm-lock.yaml'),
      bundling: {
        minify: true,
        sourceMap: true,
        target: 'node24',
        externalModules: ['@aws-sdk/*'],
      },
      environment: {
        TABLE_NAME: config.tableName,
        HOLD_TTL_SECONDS: String(props.holdTtlSeconds),
        SEATLOCK_VERSION: props.version,
        NODE_OPTIONS: '--enable-source-maps',
      },
    };

    const logGroup = (name: string) =>
      new logs.LogGroup(this, `${name}Logs`, {
        logGroupName: `/seatlock/${label}/${name}`,
        retention: logs.RetentionDays.TWO_WEEKS,
      });

    // --- API function -------------------------------------------------------
    const apiFn = new NodejsFunction(this, 'ApiFn', {
      ...fnDefaults,
      functionName: `seatlock-${label}-api`,
      entry: entry('handlers/api.ts'),
      timeout: Duration.seconds(10),
      logGroup: logGroup('api'),
    });
    apiFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'HoldsReadWrite',
        actions: [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
          'dynamodb:ConditionCheckItem',
          'dynamodb:Query',
        ],
        resources: [tableArn],
      }),
    );

    // --- Sweeper function ---------------------------------------------------
    const sweeperFn = new NodejsFunction(this, 'SweeperFn', {
      ...fnDefaults,
      functionName: `seatlock-${label}-sweeper`,
      entry: entry('handlers/sweeper.ts'),
      timeout: Duration.seconds(55),
      logGroup: logGroup('sweeper'),
    });
    sweeperFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'SweepHolds',
        actions: [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:ConditionCheckItem',
        ],
        resources: [tableArn],
      }),
    );
    sweeperFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'QueryExpiryIndex',
        actions: ['dynamodb:Query'],
        resources: [`${tableArn}/index/gsi1`],
      }),
    );

    new scheduler.Schedule(this, 'SweepEveryMinute', {
      schedule: scheduler.ScheduleExpression.rate(Duration.minutes(1)),
      target: new targets.LambdaInvoke(sweeperFn, { retryAttempts: 0 }),
      description: 'Release expired seat holds (G5)',
    });

    // --- HTTP API -----------------------------------------------------------
    this.api = new apigw.HttpApi(this, 'Api', {
      apiName: `seatlock-${label}`,
      createDefaultStage: false,
    });
    const stage = this.api.addStage('PublicStage', {
      stageName: '$default',
      autoDeploy: true,
      throttle: props.throttle,
    });
    const accessLogs = logGroup('api-access');
    const cfnStage = stage.node.defaultChild as apigw.CfnStage;
    cfnStage.accessLogSettings = {
      destinationArn: accessLogs.logGroupArn,
      format: JSON.stringify({
        requestId: '$context.requestId',
        ip: '$context.identity.sourceIp',
        route: '$context.routeKey',
        status: '$context.status',
        latencyMs: '$context.responseLatency',
        integrationLatencyMs: '$context.integrationLatency',
      }),
    };

    const integration = new HttpLambdaIntegration('ApiIntegration', apiFn);
    for (const [method, p] of [
      [apigw.HttpMethod.GET, '/health'],
      [apigw.HttpMethod.POST, '/holds'],
      [apigw.HttpMethod.GET, '/holds/{holdId}'],
      [apigw.HttpMethod.DELETE, '/holds/{holdId}'],
    ] as const) {
      this.api.addRoutes({ path: p, methods: [method], integration });
    }

    new ssm.StringParameter(this, 'ApiUrlParam', {
      parameterName: `/${config.project}/${label}/api-url`,
      stringValue: this.api.apiEndpoint,
    });
    new CfnOutput(stack, 'ApiUrl', { value: this.api.apiEndpoint });

    // --- cdk-nag: documented exceptions --------------------------------------
    NagSuppressions.addResourceSuppressions(
      [apiFn, sweeperFn],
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
    NagSuppressions.addStackSuppressions(stack, [
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'EventBridge Scheduler role generated by CDK may invoke the sweeper function and its versions/aliases (<fn>:*), nothing else.',
        appliesTo: [{ regex: '/^Resource::<BookingSweeperFn[A-Za-z0-9]+[.]Arn>:[*]$/g' }],
      },
    ]);
    NagSuppressions.addResourceSuppressions(
      this.api,
      [
        {
          id: 'AwsSolutions-APIG4',
          reason:
            'Sprint 1 test API, throttled per stage. Sprint 3 adds signed admission tokens checked at CloudFront and in the handler.',
        },
      ],
      true,
    );
  }
}
