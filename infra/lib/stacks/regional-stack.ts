import { Stack, type StackProps } from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { config, regionLabel } from '../config.js';

export interface RegionalStackProps extends StackProps {
  /** Short git SHA of the deployed commit, so each region reports what it runs. */
  readonly version: string;
}

/**
 * Everything that runs in one selling region (API, Lambdas, queues, schedules).
 * Sprint 0: only a version marker, so the deploy pipeline can be proven end to end.
 * Sprint 1 adds the table, hold API and sweeper here.
 */
export class RegionalStack extends Stack {
  constructor(scope: Construct, id: string, props: RegionalStackProps) {
    super(scope, id, props);

    new ssm.StringParameter(this, 'DeployedVersion', {
      parameterName: `/${config.project}/${regionLabel(this.region)}/version`,
      stringValue: props.version,
      description: 'Git SHA currently deployed to this region',
    });
  }
}
