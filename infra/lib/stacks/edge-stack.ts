import { CfnOutput, Duration, Fn, Stack, type StackProps } from 'aws-cdk-lib';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export interface EdgeStackProps extends StackProps {
  /** SSM parameter holding the regional API URL (Mumbai in Sprint 3; Route 53 name in Sprint 4). */
  apiUrlParam: string;
}

/**
 * The public front door: one CloudFront distribution in front of the regional API.
 *  - /api/events/*  cached at the edge for a few seconds (absorbs read storms)
 *  - /api/*         not cached; a CloudFront Function rejects unadmitted booking calls
 * The admission HMAC key is in a KeyValueStore, filled by scripts/sync-admission-key.sh.
 */
export class EdgeStack extends Stack {
  constructor(scope: Construct, id: string, props: EdgeStackProps) {
    super(scope, id, props);

    const kvs = new cloudfront.KeyValueStore(this, 'AdmissionKeys', {
      keyValueStoreName: config.edge.kvsName,
      comment: 'Seatlock waiting-room admission HMAC key (synced from Secrets Manager)',
    });

    const admissionCheck = new cloudfront.Function(this, 'AdmissionCheck', {
      functionName: 'seatlock-admission-check',
      comment: 'Reject unadmitted booking calls at the edge; strip /api prefix',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromFile({
        filePath: path.join(here, '../../edge/admission.js'),
      }),
      keyValueStore: kvs,
    });

    const apiUrl = ssm.StringParameter.valueForStringParameter(this, props.apiUrlParam);
    const apiDomain = Fn.select(2, Fn.split('/', apiUrl)); // https://<id>.execute-api.<region>.amazonaws.com
    const origin = new origins.HttpOrigin(apiDomain, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTPS_ONLY,
      originSslProtocols: [cloudfront.OriginSslPolicy.TLS_V1_2],
      readTimeout: Duration.seconds(30),
    });
    const functionAssociations = [
      { function: admissionCheck, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
    ];

    const eventCache = new cloudfront.CachePolicy(this, 'EventInfoCache', {
      cachePolicyName: 'seatlock-event-info',
      comment: 'Event pages: honour origin max-age (5 s), cap at 30 s',
      minTtl: Duration.seconds(0),
      defaultTtl: Duration.seconds(5),
      maxTtl: Duration.seconds(30),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.none(),
      headerBehavior: cloudfront.CacheHeaderBehavior.none(),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'Seatlock public API',
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200, // includes India edge locations
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        functionAssociations,
      },
      additionalBehaviors: {
        '/api/events/*': {
          origin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: eventCache,
          functionAssociations,
        },
      },
    });

    new ssm.StringParameter(this, 'DomainParam', {
      parameterName: '/seatlock/edge/domain',
      stringValue: distribution.distributionDomainName,
    });
    new CfnOutput(this, 'PublicUrl', {
      value: `https://${distribution.distributionDomainName}/api`,
    });
    new CfnOutput(this, 'KvsArn', { value: kvs.keyValueStoreArn });

    NagSuppressions.addResourceSuppressions(distribution, [
      {
        id: 'AwsSolutions-CFR1',
        reason:
          'No geo restriction: buyers may be travelling; capacity is protected by the waiting room.',
      },
      {
        id: 'AwsSolutions-CFR2',
        reason:
          'AWS WAF (~$5/month + per-request) deferred to the final demo; the edge function sheds unadmitted booking traffic.',
      },
      {
        id: 'AwsSolutions-CFR3',
        reason:
          'Access logs not needed; API Gateway access logs and CloudWatch metrics cover the experiment.',
      },
      {
        id: 'AwsSolutions-CFR4',
        reason:
          'Default *.cloudfront.net certificate cannot pin a minimum TLS version; a custom domain (Sprint 4) will use TLSv1.2_2021.',
      },
    ]);
  }
}
