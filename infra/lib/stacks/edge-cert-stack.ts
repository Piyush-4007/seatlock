import { Stack, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import type { Construct } from 'constructs';
import { config } from '../config.js';

/** CloudFront only accepts certificates from us-east-1. */
export class EdgeCertStack extends Stack {
  public readonly certificate: acm.ICertificate;

  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: config.domain.hostedZoneId,
      zoneName: config.domain.zoneName,
    });
    this.certificate = new acm.Certificate(this, 'PublicCert', {
      domainName: config.domain.public,
      validation: acm.CertificateValidation.fromDns(zone),
    });
  }
}
