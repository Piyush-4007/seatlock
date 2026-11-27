import { Stack } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as targets from 'aws-cdk-lib/aws-route53-targets';
import { Construct } from 'constructs';
import { config, regionLabel } from '../config.js';

export interface RegionalApiDomainProps {
  api: apigw.HttpApi;
}

/**
 * Gives one region's HTTP API two names:
 *  - api-<label>.seatlock.link  (simple record; direct calls, forwarding, health checks)
 *  - api.seatlock.link          (latency-based record, one per region, health-checked)
 * Route 53 answers api.seatlock.link with the nearest region whose health check passes,
 * so a dead region drops out of DNS on its own.
 */
export class RegionalApiDomain extends Construct {
  public readonly healthCheckId: string;

  constructor(scope: Construct, id: string, props: RegionalApiDomainProps) {
    super(scope, id);
    const region = Stack.of(this).region;
    const label = regionLabel(region);
    const regionalName = config.domain.regionalApi(label);

    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: config.domain.hostedZoneId,
      zoneName: config.domain.zoneName,
    });

    const cert = new acm.Certificate(this, 'Cert', {
      domainName: config.domain.api,
      subjectAlternativeNames: [regionalName],
      validation: acm.CertificateValidation.fromDns(zone),
    });

    // Our APIs use an explicit $default stage (throttled, access-logged), not the auto one.
    const stage = props.api.node.findChild('PublicStage') as apigw.HttpStage;
    const mapDomain = (cid: string, name: string) => {
      const dn = new apigw.DomainName(this, cid, {
        domainName: name,
        certificate: cert,
        securityPolicy: apigw.SecurityPolicy.TLS_1_2,
      });
      new apigw.ApiMapping(this, `${cid}Mapping`, { api: props.api, domainName: dn, stage });
      return dn;
    };
    const shared = mapDomain('SharedDomain', config.domain.api);
    const direct = mapDomain('RegionalDomain', regionalName);

    new route53.ARecord(this, 'RegionalRecord', {
      zone,
      recordName: regionalName,
      target: route53.RecordTarget.fromAlias(
        new targets.ApiGatewayv2DomainProperties(
          direct.regionalDomainName,
          direct.regionalHostedZoneId,
        ),
      ),
    });

    // Health: /health answers 503 once this region has been taken over (fenced).
    const hc = new route53.CfnHealthCheck(this, 'HealthCheck', {
      healthCheckConfig: {
        type: 'HTTPS',
        fullyQualifiedDomainName: regionalName,
        resourcePath: '/health',
        port: 443,
        requestInterval: 30,
        failureThreshold: 3,
        enableSni: true,
      },
      healthCheckTags: [{ key: 'Name', value: `seatlock-${label}-health` }],
    });
    this.healthCheckId = hc.attrHealthCheckId;

    new route53.CfnRecordSet(this, 'LatencyRecord', {
      hostedZoneId: config.domain.hostedZoneId,
      name: `${config.domain.api}.`,
      type: 'A',
      setIdentifier: region,
      region,
      healthCheckId: hc.attrHealthCheckId,
      aliasTarget: {
        dnsName: shared.regionalDomainName,
        hostedZoneId: shared.regionalHostedZoneId,
        evaluateTargetHealth: true,
      },
    });
  }
}
