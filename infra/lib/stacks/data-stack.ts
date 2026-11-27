import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';
import { config } from '../config.js';

/**
 * Owns the `seatlock` DynamoDB global table (ADR-0002). Lives in the primary
 * region with a replica in every other selling region (MREC). Kept apart from the
 * regional stacks so tearing those down never touches data.
 */
/** Secrets are read at runtime in every selling region; replicate so a region loss can't strand them. */
export const replicaRegions = () =>
  config.sellingRegions.filter((r) => r !== config.primaryRegion).map((region) => ({ region }));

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
      // Multi-Region eventual consistency; the escrow protocol makes it safe (ADR-0002).
      replicas: config.sellingRegions
        .filter((r) => r !== config.primaryRegion)
        .map((region) => ({ region })),
    });

    // Ticket signing root key. Retained: issued tickets must stay verifiable.
    // Replicated: either region must issue/verify without the other being up.
    const tickets = new secretsmanager.Secret(this, 'TicketSecret', {
      secretName: config.secrets.tickets,
      description: 'Root key for signing Seatlock tickets (QR payloads)',
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      replicaRegions: replicaRegions(),
      removalPolicy: RemovalPolicy.RETAIN,
    });
    NagSuppressions.addResourceSuppressions(tickets, [
      {
        id: 'AwsSolutions-SMG4',
        reason:
          'Rotating a ticket-signing key needs key versioning in the verifier (kid); out of scope for the experiment.',
      },
    ]);

    // Waiting-room HMAC key. Retained: rotating it logs every queued buyer out.
    const admission = new secretsmanager.Secret(this, 'AdmissionSecret', {
      secretName: config.secrets.admission,
      description: 'HMAC key for queue tickets and admission tokens (mirrored to CloudFront KVS)',
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
      replicaRegions: replicaRegions(),
      removalPolicy: RemovalPolicy.RETAIN,
    });
    NagSuppressions.addResourceSuppressions(admission, [
      {
        id: 'AwsSolutions-SMG4',
        reason:
          'Rotation would need a dual-key window at the edge and in Lambda; tokens live 10 minutes. Revisit before real traffic.',
      },
    ]);

    // Load-test histories + summaries (read by the history checker). Kept across teardowns.
    const results = new s3.Bucket(this, 'ResultsBucket', {
      bucketName: config.resultsBucket,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: false,
      lifecycleRules: [{ expiration: Duration.days(90) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    NagSuppressions.addResourceSuppressions(results, [
      {
        id: 'AwsSolutions-S1',
        reason:
          'Private test-results bucket written only by the load runners role; server access logs add cost and nothing to the experiment.',
      },
    ]);
  }
}
