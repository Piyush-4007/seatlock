import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';
import { config } from '../config.js';

/**
 * Owns the `seatlock` DynamoDB global table (ADR-0002). Lives in the primary
 * region; replicas are added here (Hyderabad in Sprint 4). Kept apart from the
 * regional stacks so tearing those down never touches data.
 */
export class DataStack extends Stack {
  public readonly table: dynamodb.TableV2;

  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    this.table = new dynamodb.TableV2(this, 'Table', {
      tableName: config.tableName,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: 'ttl',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
      globalSecondaryIndexes: [
        {
          // Sparse "holds by expiry minute" index for the sweeper (design §4).
          indexName: 'gsi1',
          partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
          sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.NUMBER },
          projectionType: dynamodb.ProjectionType.KEYS_ONLY,
        },
      ],
      // Sprint 4: replicas: [{ region: 'ap-south-2' }]
    });

    // Ticket signing root key. Retained: issued tickets must stay verifiable.
    // Sprint 4: replicate to Hyderabad so either region can issue/verify.
    const tickets = new secretsmanager.Secret(this, 'TicketSecret', {
      secretName: config.secrets.tickets,
      description: 'Root key for signing Seatlock tickets (QR payloads)',
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });
    NagSuppressions.addResourceSuppressions(tickets, [
      {
        id: 'AwsSolutions-SMG4',
        reason:
          'Rotating a ticket-signing key needs key versioning in the verifier (kid); out of scope for the experiment.',
      },
    ]);
  }
}
