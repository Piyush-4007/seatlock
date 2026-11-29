import {
  CfnOutput,
  RemovalPolicies,
  RemovalPolicy,
  Stack,
  Tags,
  type StackProps,
} from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { config } from '../config.js';
import { throttledHttpApi } from '../constructs/http-api.js';
import { seatlockFunction } from '../constructs/node-fn.js';

export const B3_TABLE = 'seatlock-b3';
export const B3_REPLICA_REGION = 'ap-southeast-1';
export const B3_WITNESS_REGION = 'ap-northeast-1';

export interface B3StackProps extends StackProps {
  throttle: { rateLimit: number; burstLimit: number };
}

/**
 * TEST-ONLY baseline B3 (services/booking/src/b3.ts): a multi-Region strongly consistent
 * DynamoDB table (Mumbai + Singapore replicas, Tokyo witness) and two seat-claim APIs, one
 * writing to each replica. Deployed for the benchmark, destroyed after (the table too).
 *
 * Both APIs run in Mumbai: the account's Lambda concurrency in Singapore is 10 (an increase
 * is an account change, not made unattended). The "Singapore" API's Lambda talks to the
 * Singapore replica's endpoint, so with buyers in Mumbai every request still crosses
 * Mumbai <-> Singapore once, as it would through an API hosted in Singapore.
 */
export class B3Stack extends Stack {
  constructor(scope: Construct, id: string, props: B3StackProps) {
    super(scope, id, props);
    const region = Stack.of(this).region;
    Tags.of(this).add('seatlock-role', 'baseline-b3');
    // Test-only: nothing outlives the stack (29 Nov: its retained log groups blocked a redeploy).
    RemovalPolicies.of(this).destroy();

    // L1 on purpose: TableV2 (CDK 2.278) still validates MRSC against the original region
    // list and rejects Mumbai, which AWS added in Sep 2026. CloudFormation is the judge.
    const table = new dynamodb.CfnGlobalTable(this, 'Table', {
      tableName: B3_TABLE,
      attributeDefinitions: [
        { attributeName: 'pk', attributeType: 'S' },
        { attributeName: 'sk', attributeType: 'S' },
      ],
      keySchema: [
        { attributeName: 'pk', keyType: 'HASH' },
        { attributeName: 'sk', keyType: 'RANGE' },
      ],
      billingMode: 'PAY_PER_REQUEST',
      multiRegionConsistency: 'STRONG',
      replicas: [
        { region, pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true } },
        {
          region: B3_REPLICA_REGION,
          pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        },
      ],
      globalTableWitnesses: [{ region: B3_WITNESS_REGION }],
    });
    table.applyRemovalPolicy(RemovalPolicy.DESTROY);

    for (const [label, replica] of [
      ['mum', region],
      ['sin', B3_REPLICA_REGION],
    ] as const) {
      const fn = seatlockFunction(this, `B3Fn${label}`, {
        entry: 'services/booking/src/handlers/b3.ts',
        functionName: `seatlock-b3-${label}`,
        logGroupName: `/seatlock/b3/${label}`,
        environment: { B3_TABLE, B3_REPLICA_REGION: replica },
      });
      fn.node.addDependency(table);
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ['dynamodb:UpdateItem', 'dynamodb:GetItem', 'dynamodb:Query'],
          resources: [`arn:aws:dynamodb:${replica}:${config.account}:table/${B3_TABLE}`],
        }),
      );
      const api = throttledHttpApi(this, `Api${label}`, {
        apiName: `seatlock-b3-${label}`,
        accessLogGroupName: `/seatlock/b3/${label}/api-access`,
        throttle: props.throttle,
        handler: fn,
        authReason:
          'Test-only benchmark API, destroyed after the run; throttled; buyer ids are synthetic.',
        routes: [
          [apigw.HttpMethod.GET, '/health'],
          [apigw.HttpMethod.POST, '/b3/holds'],
          [apigw.HttpMethod.POST, '/b3/confirm'],
        ],
      });
      new CfnOutput(this, `ApiUrl${label}`, { value: api.apiEndpoint });
    }
  }
}
