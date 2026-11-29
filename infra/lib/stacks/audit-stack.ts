import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';
import { config } from '../config.js';

/**
 * Account audit trail: one multi-region CloudTrail trail of management events (the first copy
 * is free), with log-file validation, into a private bucket kept for a year. Added after the
 * Cleave scan flagged "no multi-region trail" (docs/security.md §8).
 */
export class AuditStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    const bucket = new s3.Bucket(this, 'TrailBucket', {
      bucketName: `seatlock-audit-${this.account}`,
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      lifecycleRules: [{ expiration: Duration.days(365) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    new cloudtrail.Trail(this, 'Trail', {
      trailName: `${config.project}-audit`,
      bucket,
      isMultiRegionTrail: true,
      includeGlobalServiceEvents: true,
      enableFileValidation: true,
      managementEvents: cloudtrail.ReadWriteType.ALL,
    });

    NagSuppressions.addResourceSuppressions(bucket, [
      {
        id: 'AwsSolutions-S1',
        reason:
          'This bucket holds the access record itself (CloudTrail); logging access to it into another bucket adds cost and no new information here.',
      },
    ]);
  }
}
