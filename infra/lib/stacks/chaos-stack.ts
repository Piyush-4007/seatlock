import { CfnOutput, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as fis from 'aws-cdk-lib/aws-fis';
import * as iam from 'aws-cdk-lib/aws-iam';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';
import { config, regionLabel } from '../config.js';

/**
 * TEST-ONLY. AWS FIS experiment for the Sprint 5 drill (Mumbai: FIS isn't offered in
 * Hyderabad): really pause DynamoDB global-table replication INTO this region's replica for 2 minutes in the middle of a sale (the
 * counterpart of the simulated lag in src/chaos.ts). Stop condition: this region's
 * webhook DLQ alarm, i.e. confirms giving up. Deployed for a drill session, destroyed after.
 * Run with chaos/fis.ts. FIS bills per action-minute (~$0.10), so runs stay short.
 */
export class ChaosStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const region = Stack.of(this).region;
    const label = regionLabel(region);
    Tags.of(this).add('seatlock-role', 'chaos');
    const tableArn = `arn:aws:dynamodb:${region}:${config.account}:table/${config.tableName}`;
    const stopAlarm = `arn:aws:cloudwatch:${region}:${config.account}:alarm:seatlock-${label}-webhooks-dlq-not-empty`;

    const role = new iam.Role(this, 'FisRole', {
      roleName: `SeatlockFIS-${label}`,
      assumedBy: new iam.ServicePrincipal('fis.amazonaws.com'),
      description: 'Only what the Seatlock FIS experiment needs (pause replication)',
    });
    // aws:dynamodb:global-table-pause-replication works by attaching (then removing) a
    // resource policy on the target replica that denies the replication service.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'dynamodb:PutResourcePolicy',
          'dynamodb:DeleteResourcePolicy',
          'dynamodb:GetResourcePolicy',
          'dynamodb:DescribeTable',
        ],
        // Every replica of the global table: pausing replication INTO this region also
        // touches the other replicas (drill f1: AuthorizationFailure when scoped to one),
        // and their streams (29 Nov: AccessDenied on GetResourcePolicy for table/<t>/stream/*,
        // after the table policy was already in place, so replication paused ~1.5 min anyway).
        resources: [
          `arn:aws:dynamodb:*:${config.account}:table/${config.tableName}`,
          `arn:aws:dynamodb:*:${config.account}:table/${config.tableName}/stream/*`,
        ],
      }),
    );
    role.addToPolicy(new iam.PolicyStatement({ actions: ['tag:GetResources'], resources: ['*'] }));

    const template = new fis.CfnExperimentTemplate(this, 'PauseReplication', {
      description: `Pause DynamoDB replication into ${region} for 2 minutes`,
      roleArn: role.roleArn,
      tags: { Name: `seatlock-${label}-pause-replication` },
      targets: {
        table: {
          resourceType: 'aws:dynamodb:global-table',
          resourceArns: [tableArn],
          selectionMode: 'ALL',
        },
      },
      actions: {
        pause: {
          actionId: 'aws:dynamodb:global-table-pause-replication',
          parameters: { duration: 'PT2M' },
          targets: { Tables: 'table' },
        },
      },
      stopConditions: [{ source: 'aws:cloudwatch:alarm', value: stopAlarm }],
    });
    new CfnOutput(this, 'TemplateId', { value: template.attrId });

    NagSuppressions.addResourceSuppressions(
      role,
      [
        {
          id: 'AwsSolutions-IAM5',
          reason: 'tag:GetResources does not support resource-level permissions.',
        },
      ],
      true,
    );
  }
}
