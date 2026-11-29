import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as r53targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';
import path from 'node:path';
import { config } from '../config.js';
import { repoRoot } from '../constructs/node-fn.js';

/**
 * The showcase site at https://seatlock.link: static files (site/) in a private bucket behind
 * CloudFront (origin access control). Lives in us-east-1 so the certificate, bucket and
 * distribution are one stack. It reads only public data: recorded drill replays and the
 * regions' /health endpoints (CORS-enabled for this origin).
 */
export class SiteStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);
    const apex = config.domain.zoneName;
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: config.domain.hostedZoneId,
      zoneName: apex,
    });

    const cert = new acm.Certificate(this, 'Cert', {
      domainName: apex,
      subjectAlternativeNames: [`www.${apex}`],
      validation: acm.CertificateValidation.fromDns(zone),
    });

    const bucket = new s3.Bucket(this, 'SiteBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: false,
    });

    const headers = new cloudfront.ResponseHeadersPolicy(this, 'Headers', {
      responseHeadersPolicyName: 'seatlock-site-headers',
      securityHeadersBehavior: {
        contentSecurityPolicy: {
          contentSecurityPolicy: [
            "default-src 'self'",
            "img-src 'self' data:",
            "style-src 'self'",
            "font-src 'self'",
            "connect-src 'self' https://api-mum.seatlock.link https://api-hyd.seatlock.link",
            "media-src 'self'",
            "frame-ancestors 'none'",
            "base-uri 'none'",
            "form-action 'none'",
          ].join('; '),
          override: true,
        },
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(365),
          includeSubdomains: true,
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
      },
    });

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'Seatlock showcase site',
      domainNames: [apex, `www.${apex}`],
      certificate: cert,
      defaultRootObject: 'index.html',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
        compress: true,
      },
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 404, responsePagePath: '/404.html' },
        { httpStatus: 404, responseHttpStatus: 404, responsePagePath: '/404.html' },
      ],
    });

    for (const name of [apex, `www.${apex}`]) {
      const target = route53.RecordTarget.fromAlias(new r53targets.CloudFrontTarget(distribution));
      const id = name === apex ? 'Apex' : 'Www';
      new route53.ARecord(this, `${id}A`, { zone, recordName: name, target });
      new route53.AaaaRecord(this, `${id}Aaaa`, { zone, recordName: name, target });
    }

    new s3deploy.BucketDeployment(this, 'Deploy', {
      sources: [s3deploy.Source.asset(path.join(repoRoot, 'site'))],
      destinationBucket: bucket,
      distribution,
      distributionPaths: ['/*'],
      memoryLimit: 512,
    });

    new CfnOutput(this, 'SiteUrl', { value: `https://${apex}` });

    NagSuppressions.addResourceSuppressions(distribution, [
      { id: 'AwsSolutions-CFR1', reason: 'Public portfolio site: no geo restriction.' },
      {
        id: 'AwsSolutions-CFR2',
        reason: 'Static public site with no forms or writes; WAF adds ~$5/month for no benefit.',
      },
      {
        id: 'AwsSolutions-CFR3',
        reason: 'Access logs for a static portfolio page add cost and nothing to the project.',
      },
    ]);
    NagSuppressions.addResourceSuppressions(bucket, [
      {
        id: 'AwsSolutions-S1',
        reason: 'Private origin bucket read only by CloudFront (OAC); content is public anyway.',
      },
    ]);
    NagSuppressions.addStackSuppressions(this, [
      {
        id: 'AwsSolutions-IAM4',
        reason:
          'CDK BucketDeployment handler: AWSLambdaBasicExecutionRole only writes its own logs.',
      },
      {
        id: 'AwsSolutions-IAM5',
        reason:
          'CDK BucketDeployment handler: object-level wildcards on the CDK assets bucket and this site bucket only.',
      },
      { id: 'AwsSolutions-L1', reason: 'Runtime of the CDK-managed BucketDeployment handler.' },
    ]);
  }
}
