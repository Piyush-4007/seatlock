import { CfnOutput, Duration, Stack } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as targets from 'aws-cdk-lib/aws-scheduler-targets';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { NagSuppressions } from 'cdk-nag';
import { Construct } from 'constructs';
import { config, peerRegion, regionLabel } from '../config.js';
import { throttledHttpApi } from './http-api.js';
import { seatlockFunction, suppressSecretSuffix } from './node-fn.js';
import { queueWithDlq } from './queues.js';

export interface BookingServiceProps {
  version: string;
  holdTtlSeconds: number;
  throttle: { rateLimit: number; burstLimit: number };
  /** SSM parameter holding the payment gateway's base URL (resolved at deploy time). */
  gatewayUrlParam: string;
}

/**
 * The booking service for one region:
 *  - HTTP API: holds, orders, gateway webhooks
 *  - webhook intake queue -> worker (order state machine)
 *  - refund workflow (Step Functions Standard)
 *  - sweeper (every minute) and reconciler (nightly)
 *  - least-privilege roles, alarms on the money invariants
 */
export class BookingService extends Construct {
  public readonly api: apigw.HttpApi;

  constructor(scope: Construct, id: string, props: BookingServiceProps) {
    super(scope, id);
    const stack = Stack.of(this);
    const label = regionLabel(stack.region);
    const tableArn = `arn:aws:dynamodb:${stack.region}:${stack.account}:table/${config.tableName}`;
    const peer = peerRegion(stack.region);
    const peerTableArn = `arn:aws:dynamodb:${peer}:${stack.account}:table/${config.tableName}`;
    const witnessArn = `arn:aws:dynamodb:${config.witness.region}:${stack.account}:table/${config.witness.tableName}`;
    const gatewaySecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'GatewaySecret',
      config.secrets.gateway,
    );
    const ticketSecret = secretsmanager.Secret.fromSecretNameV2(
      this,
      'TicketSecret',
      config.secrets.tickets,
    );

    // 20 receives: a confirm waiting on cross-region replication is retried every ~2 s
    // (each try waits up to 8 s), so ~3 min before the DLQ. Storms saw 20-40 s replication spikes.
    const { queue: webhookQueue } = queueWithDlq(
      this,
      'Webhooks',
      `seatlock-${label}-webhooks`,
      undefined,
      20,
    );

    const baseEnv = {
      TABLE_NAME: config.tableName,
      HOLD_TTL_SECONDS: String(props.holdTtlSeconds),
      SEATLOCK_VERSION: props.version,
      GATEWAY_URL: `https://${config.domain.gateway}`,
      GATEWAY_SECRET_ID: config.secrets.gateway,
      TICKET_SECRET_ID: config.secrets.tickets,
      // Escrow (docs/design.md §5)
      MULTI_REGION: 'true',
      PEER_REGION: peer,
      PEER_API_URL: `https://${config.domain.regionalApi(regionLabel(peer))}`,
      WITNESS_REGION: config.witness.region,
      WITNESS_TABLE: config.witness.tableName,
      // Drill-only fault injection (services/booking/src/chaos.ts): a session deploy with
      // SEATLOCK_CHAOS=1 turns it on; CI never sets it, so every push turns it off again.
      ...(config.chaosEnabled ? { SEATLOCK_CHAOS: '1' } : {}),
    };
    // Log-group construct ids of the Sprint 1 functions are kept so CloudFormation
    // updates them in place instead of re-creating (their names are fixed).
    const legacyLogIds: Record<string, string> = { api: 'apiLogs', sweeper: 'sweeperLogs' };
    const fn = (
      id: string,
      file: string,
      name: string,
      extra: { timeout?: Duration; env?: Record<string, string> } = {},
    ) =>
      seatlockFunction(this, id, {
        entry: `services/booking/src/handlers/${file}.ts`,
        functionName: `seatlock-${label}-${name}`,
        logGroupName: `/seatlock/${label}/${name}`,
        ...(legacyLogIds[name] ? { logGroupId: legacyLogIds[name] } : {}),
        ...(extra.timeout ? { timeout: extra.timeout } : {}),
        environment: { ...baseEnv, ...extra.env },
      });
    const tableAccess = (f: NodejsFunction, actions: string[]) =>
      f.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'TableAccess',
          actions: actions.map((a) => `dynamodb:${a}`),
          resources: [tableArn],
        }),
      );
    const readSecrets = (f: NodejsFunction) => {
      gatewaySecret.grantRead(f);
      ticketSecret.grantRead(f);
      suppressSecretSuffix(f, [config.secrets.gateway, config.secrets.tickets]);
    };
    const RW = ['GetItem', 'PutItem', 'UpdateItem', 'ConditionCheckItem', 'Query'];
    /** Slot checks (takeover state, degraded-confirm rule) read the witness. */
    const witnessRead = (f: NodejsFunction) =>
      f.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'WitnessRead',
          actions: ['dynamodb:GetItem'],
          resources: [witnessArn],
        }),
      );
    /** Replicate-before-confirm reads the peer region's replica (design §5.6). */
    const peerRead = (f: NodejsFunction) =>
      f.addToRolePolicy(
        new iam.PolicyStatement({
          sid: 'PeerReplicaRead',
          actions: ['dynamodb:GetItem', 'dynamodb:Query'],
          resources: [peerTableArn],
        }),
      );

    // --- refund workflow ----------------------------------------------------
    const refundTaskFn = fn('RefundTaskFn', 'refund-task', 'refund-task', {
      timeout: Duration.seconds(20),
    });
    tableAccess(refundTaskFn, ['GetItem', 'UpdateItem']);
    readSecrets(refundTaskFn);

    const retry = {
      errors: ['States.ALL'],
      interval: Duration.seconds(2),
      maxAttempts: 6,
      backoffRate: 2,
    };
    const request = new tasks.LambdaInvoke(this, 'RequestRefund', {
      lambdaFunction: refundTaskFn,
      payload: sfn.TaskInput.fromObject({
        action: 'request',
        'orderId.$': '$.orderId',
        'intentId.$': '$.intentId',
        'reason.$': '$.reason',
      }),
      resultSelector: { 'refundId.$': '$.Payload.refundId' },
      resultPath: '$.req',
    }).addRetry(retry);
    const check = new tasks.LambdaInvoke(this, 'CheckRefund', {
      lambdaFunction: refundTaskFn,
      payload: sfn.TaskInput.fromObject({
        action: 'check',
        'orderId.$': '$.orderId',
        'intentId.$': '$.intentId',
        'reason.$': '$.reason',
        'refundId.$': '$.req.refundId',
      }),
      resultSelector: { 'done.$': '$.Payload.done' },
      resultPath: '$.check',
    }).addRetry(retry);
    const wait = new sfn.Wait(this, 'WaitForGateway', {
      time: sfn.WaitTime.duration(Duration.seconds(5)),
    });
    const done = new sfn.Succeed(this, 'Refunded');
    const definition = request
      .next(wait)
      .next(check)
      .next(
        new sfn.Choice(this, 'IsRefunded?')
          .when(sfn.Condition.booleanEquals('$.check.done', true), done)
          .otherwise(wait),
      );

    const refundMachine = new sfn.StateMachine(this, 'RefundWorkflow', {
      stateMachineName: `seatlock-${label}-refund`,
      stateMachineType: sfn.StateMachineType.STANDARD,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      timeout: Duration.hours(1),
      tracingEnabled: true,
      logs: {
        destination: new logs.LogGroup(this, 'RefundWorkflowLogs', {
          logGroupName: `/seatlock/${label}/refund-workflow`,
          retention: logs.RetentionDays.TWO_WEEKS,
        }),
        level: sfn.LogLevel.ALL,
      },
    });
    const startRefund = (f: NodejsFunction) => {
      refundMachine.grantStartExecution(f);
      f.addEnvironment('REFUND_STATE_MACHINE_ARN', refundMachine.stateMachineArn);
    };

    // --- API ------------------------------------------------------------------
    const apiFn = fn('ApiFn', 'api', 'api', {
      env: {
        WEBHOOK_QUEUE_URL: webhookQueue.queueUrl,
        ADMISSION_SECRET_ID: config.secrets.admission,
      },
    });
    tableAccess(apiFn, [...RW, 'DeleteItem']);
    readSecrets(apiFn);
    secretsmanager.Secret.fromSecretNameV2(
      this,
      'AdmissionSecret',
      config.secrets.admission,
    ).grantRead(apiFn);
    suppressSecretSuffix(apiFn, [config.secrets.admission]);
    webhookQueue.grantSendMessages(apiFn);
    startRefund(apiFn);
    peerRead(apiFn);
    witnessRead(apiFn);

    // --- webhook worker -------------------------------------------------------
    const workerFn = fn('WebhookWorkerFn', 'webhook-worker', 'webhook-worker', {
      timeout: Duration.seconds(30),
    });
    tableAccess(workerFn, RW);
    readSecrets(workerFn);
    startRefund(workerFn);
    peerRead(workerFn);
    witnessRead(workerFn);
    workerFn.addEventSource(
      new SqsEventSource(webhookQueue, {
        batchSize: 10,
        reportBatchItemFailures: true,
        maxConcurrency: config.sqsMaxConcurrency,
      }),
    );

    // --- sweeper --------------------------------------------------------------
    const sweeperFn = fn('SweeperFn', 'sweeper', 'sweeper', { timeout: Duration.seconds(55) });
    tableAccess(sweeperFn, RW);
    sweeperFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'QueryExpiryIndex',
        actions: ['dynamodb:Query'],
        resources: [`${tableArn}/index/gsi1`],
      }),
    );
    readSecrets(sweeperFn);
    startRefund(sweeperFn);
    peerRead(sweeperFn);
    witnessRead(sweeperFn);
    new scheduler.Schedule(this, 'SweepEveryMinute', {
      schedule: scheduler.ScheduleExpression.rate(Duration.minutes(1)),
      target: new targets.LambdaInvoke(sweeperFn, { retryAttempts: 0 }),
      description: 'Release expired seat holds after settling their orders (G5)',
    });

    // --- lease renewer / takeover watchdog (escrow, design §5.4) ------------------
    // Runs every minute and loops for ~55 s while a sale is armed; exits at once otherwise.
    const leaseFn = fn('LeaseFn', 'lease', 'lease', {
      timeout: Duration.seconds(70),
      // Renew only while this region can actually serve: probe its own public API (ADR-0014).
      env: { SELF_HEALTH_URL: `https://${config.domain.regionalApi(label)}/health` },
    });
    tableAccess(leaseFn, RW);
    leaseFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'WitnessLeases',
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
        resources: [witnessArn],
      }),
    );
    new scheduler.Schedule(this, 'LeaseEveryMinute', {
      schedule: scheduler.ScheduleExpression.rate(Duration.minutes(1)),
      target: new targets.LambdaInvoke(leaseFn, { retryAttempts: 0 }),
      description: 'Renew this region lease at the witness; take over a dead peer (escrow)',
    });

    // --- reconciler -----------------------------------------------------------
    const reconFn = fn('ReconcilerFn', 'reconciler', 'reconciler', {
      timeout: Duration.minutes(5),
    });
    tableAccess(reconFn, ['GetItem', 'PutItem']);
    readSecrets(reconFn);
    new scheduler.Schedule(this, 'ReconcileNightly', {
      schedule: scheduler.ScheduleExpression.cron({ hour: '20', minute: '30' }), // 02:00 IST
      target: new targets.LambdaInvoke(reconFn, { retryAttempts: 2 }),
      description:
        'Every captured payment ends in a ticket or a refund (G4); no order keeps two captures (G3)',
    });

    NagSuppressions.addStackSuppressions(stack, [
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'CDK-generated roles may invoke a specific function and its versions/aliases (<fn>:*), nothing else.',
        appliesTo: [
          { regex: '/^Resource::<BookingRefundTaskFn[A-Za-z0-9]+[.]Arn>:[*]$/g' },
          { regex: '/^Resource::<BookingSweeperFn[A-Za-z0-9]+[.]Arn>:[*]$/g' },
          { regex: '/^Resource::<BookingReconcilerFn[A-Za-z0-9]+[.]Arn>:[*]$/g' },
          { regex: '/^Resource::<BookingLeaseFn[A-Za-z0-9]+[.]Arn>:[*]$/g' },
        ],
      },
    ]);
    NagSuppressions.addResourceSuppressions(
      refundMachine,
      [
        {
          id: 'AwsSolutions-IAM5',
          reason:
            'Step Functions log delivery and X-Ray actions require Resource "*" (AWS documented); scoped to this state machine role.',
          appliesTo: ['Resource::*'],
        },
      ],
      true,
    );

    // --- HTTP API -------------------------------------------------------------
    const api = (this.api = throttledHttpApi(this, 'Api', {
      apiName: `seatlock-${label}`,
      accessLogGroupName: `/seatlock/${label}/api-access`,
      accessLogGroupId: 'api-accessLogs',
      throttle: props.throttle,
      handler: apiFn,
      routes: [
        [apigw.HttpMethod.GET, '/health'],
        [apigw.HttpMethod.GET, '/events/{eventId}'],
        [apigw.HttpMethod.POST, '/queue/join'],
        [apigw.HttpMethod.GET, '/queue/status'],
        [apigw.HttpMethod.POST, '/holds'],
        [apigw.HttpMethod.GET, '/holds/{holdId}'],
        [apigw.HttpMethod.DELETE, '/holds/{holdId}'],
        [apigw.HttpMethod.POST, '/orders'],
        [apigw.HttpMethod.GET, '/orders/{orderId}'],
        [apigw.HttpMethod.POST, '/webhooks/payment'],
      ],
      authReason:
        'Throttled per stage. Webhooks are HMAC-verified in the handler. Sprint 3 adds signed admission tokens checked at CloudFront and in the handler.',
    }));
    new ssm.StringParameter(this, 'ApiUrlParam', {
      parameterName: `/${config.project}/${label}/api-url`,
      stringValue: api.apiEndpoint,
    });
    new CfnOutput(stack, 'ApiUrl', { value: api.apiEndpoint });

    // --- money alarms (no actions yet: visible in the console / dashboard) ------
    const metric = (name: string, stat = 'Maximum') =>
      new cloudwatch.Metric({
        namespace: 'Seatlock',
        metricName: name,
        dimensionsMap: { Region: stack.region },
        statistic: stat,
        period: Duration.hours(1),
      });
    for (const [name, desc] of [
      ['ReconOrphans', 'G4: captured payments with neither a ticket nor a refund'],
      ['ReconDoubleCharges', 'G3: an order kept more than one capture'],
      ['SweepErrors', 'Sweeper could not settle/release some holds (watermark held back)'],
      ['WebhooksUnmatched', 'Gateway reported a payment for an unknown order'],
    ] as const) {
      new cloudwatch.Alarm(this, `${name}Alarm`, {
        alarmName: `seatlock-${label}-${name}`,
        alarmDescription: desc,
        metric: metric(name),
        threshold: 0,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    }
    new cloudwatch.Alarm(this, 'RefundWorkflowFailedAlarm', {
      alarmName: `seatlock-${label}-refund-workflow-failed`,
      alarmDescription: 'A refund workflow failed or timed out: money may be stuck',
      metric: refundMachine.metricFailed({ period: Duration.minutes(5) }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  }
}
