import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import type { Construct } from 'constructs';
import { config } from '../config.js';

/**
 * The lease referee (docs/design.md §5.4, ADR-0010). One small single-region table in a
 * THIRD region. Each selling region's lease is an item here; renewals and takeovers are
 * conditional writes on it, so it is linearizable: a network split between Mumbai and
 * Hyderabad can never produce two owners of the same seats.
 */
export class WitnessStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    new dynamodb.TableV2(this, 'Witness', {
      tableName: config.witness.tableName,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
  }
}
