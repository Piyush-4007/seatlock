import { Stack, type StackProps } from 'aws-cdk-lib';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { config, regionLabel } from '../config.js';
import { BookingService } from '../constructs/booking-service.js';
import { RegionalApiDomain } from '../constructs/regional-api-domain.js';

export interface RegionalStackProps extends StackProps {
  /** Git SHA of the deployed commit, so each region reports what it runs. */
  readonly version: string;
  /** Deploy the booking API + sweeper in this region. */
  readonly booking: boolean;
  /** SSM parameter with the payment gateway URL (required when booking is on). */
  readonly gatewayUrlParam?: string;
}

/**
 * Everything that runs in one selling region. The table itself lives in the
 * data stack (a global table replica exists in each selling region).
 */
export class RegionalStack extends Stack {
  public readonly booking?: BookingService;

  constructor(scope: Construct, id: string, props: RegionalStackProps) {
    super(scope, id, props);

    new ssm.StringParameter(this, 'DeployedVersion', {
      parameterName: `/${config.project}/${regionLabel(this.region)}/version`,
      stringValue: props.version,
      description: 'Git SHA currently deployed to this region',
    });

    if (props.booking) {
      this.booking = new BookingService(this, 'Booking', {
        version: props.version,
        holdTtlSeconds: config.holdTtlSeconds,
        throttle: config.apiThrottle,
        gatewayUrlParam: props.gatewayUrlParam ?? '/seatlock/mockgw/api-url',
      });
      new RegionalApiDomain(this, 'ApiDomain', { api: this.booking.api });
    }
  }
}
