import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as r53targets from 'aws-cdk-lib/aws-route53-targets';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';
import { config } from '../config.js';
import { replicaRegions } from './data-stack.js';
import { throttledHttpApi } from '../constructs/http-api.js';
import { seatlockFunction } from '../constructs/node-fn.js';
import { queueWithDlq } from '../constructs/queues.js';

/**
 * A fake Razorpay-style card gateway (no real money) with fault-injection switches.
 * Its own table, secret and API, so it behaves like an external dependency.
 */
export class MockGatewayStack extends Stack {
  public readonly apiUrlParam: string = '/seatlock/mockgw/api-url';

  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    const secret = new secretsmanager.Secret(this, 'RootSecret', {
      secretName: config.secrets.gateway,
      description: 'Mock gateway root secret; API key and webhook secret are derived from it',
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      // Hyderabad verifies webhooks and calls the gateway too.
      replicaRegions: replicaRegions(),
      removalPolicy: RemovalPolicy.DESTROY,
    });
    NagSuppressions.addResourceSuppressions(secret, [
      {
        id: 'AwsSolutions-SMG4',
        reason:
          'Test-only mock gateway secret; rotation would need a coordinated merchant/gateway key rollover that adds nothing to the experiment.',
      },
    ]);

    const table = new dynamodb.TableV2(this, 'Table', {
      tableName: 'seatlock-mockgw',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.DESTROY,
      globalSecondaryIndexes: [
        {
          indexName: 'gsi1',
          partitionKey: { name: 'gsi1pk', type: dynamodb.AttributeType.STRING },
          sortKey: { name: 'gsi1sk', type: dynamodb.AttributeType.NUMBER },
          projectionType: dynamodb.ProjectionType.KEYS_ONLY,
        },
      ],
    });

    const { queue } = queueWithDlq(this, 'Deliveries', 'seatlock-mockgw-deliveries');

    const env = {
      GATEWAY_TABLE: table.tableName,
      GATEWAY_SECRET_ID: config.secrets.gateway,
      DELIVERY_QUEUE_URL: queue.queueUrl,
    };

    const apiFn = seatlockFunction(this, 'ApiFn', {
      entry: 'mock-gateway/src/handlers/api.ts',
      functionName: 'seatlock-mockgw-api',
      logGroupName: '/seatlock/mockgw/api',
      environment: env,
    });
    apiFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'GatewayTable',
        actions: [
          'dynamodb:GetItem',
          'dynamodb:PutItem',
          'dynamodb:UpdateItem',
          'dynamodb:ConditionCheckItem',
        ],
        resources: [table.tableArn],
      }),
    );
    apiFn.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ListByDay',
        actions: ['dynamodb:Query'],
        resources: [`${table.tableArn}/index/gsi1`],
      }),
    );
    queue.grantSendMessages(apiFn);
    secret.grantRead(apiFn);

    const deliverFn = seatlockFunction(this, 'DeliverFn', {
      entry: 'mock-gateway/src/handlers/deliver.ts',
      functionName: 'seatlock-mockgw-deliver',
      logGroupName: '/seatlock/mockgw/deliver',
      timeout: Duration.seconds(30),
      environment: { GATEWAY_SECRET_ID: config.secrets.gateway },
    });
    secret.grantRead(deliverFn);
    deliverFn.addEventSource(
      new SqsEventSource(queue, {
        batchSize: 10,
        reportBatchItemFailures: true,
        maxConcurrency: config.sqsMaxConcurrency,
      }),
    );

    const api = throttledHttpApi(this, 'Api', {
      apiName: 'seatlock-mockgw',
      accessLogGroupName: '/seatlock/mockgw/api-access',
      throttle: config.apiThrottle,
      handler: apiFn,
      routes: [
        [apigw.HttpMethod.POST, '/v1/intents'],
        [apigw.HttpMethod.GET, '/v1/intents/{id}'],
        [apigw.HttpMethod.POST, '/v1/intents/{id}/cancel'],
        [apigw.HttpMethod.POST, '/v1/intents/{id}/pay'],
        [apigw.HttpMethod.POST, '/v1/refunds'],
        [apigw.HttpMethod.GET, '/v1/refunds/{id}'],
        [apigw.HttpMethod.GET, '/v1/payments'],
        [apigw.HttpMethod.GET, '/v1/admin/faults'],
        [apigw.HttpMethod.PUT, '/v1/admin/faults'],
      ],
      authReason:
        'Mock gateway: merchant routes check an API key in the handler; /pay is authenticated by the intent client secret, like a real checkout.',
    });

    new ssm.StringParameter(this, 'ApiUrlParam', {
      parameterName: this.apiUrlParam,
      stringValue: api.apiEndpoint,
    });
    // A stable public name (like a real provider's api.razorpay.com): both selling regions
    // use the same constant URL, no cross-region parameter lookups.
    const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
      hostedZoneId: config.domain.hostedZoneId,
      zoneName: config.domain.zoneName,
    });
    const cert = new acm.Certificate(this, 'Cert', {
      domainName: config.domain.gateway,
      validation: acm.CertificateValidation.fromDns(zone),
    });
    const domain = new apigw.DomainName(this, 'Domain', {
      domainName: config.domain.gateway,
      certificate: cert,
      securityPolicy: apigw.SecurityPolicy.TLS_1_2,
    });
    new apigw.ApiMapping(this, 'DomainMapping', {
      api,
      domainName: domain,
      stage: api.node.findChild('PublicStage') as apigw.HttpStage,
    });
    new route53.ARecord(this, 'Record', {
      zone,
      recordName: config.domain.gateway,
      target: route53.RecordTarget.fromAlias(
        new r53targets.ApiGatewayv2DomainProperties(
          domain.regionalDomainName,
          domain.regionalHostedZoneId,
        ),
      ),
    });
    new CfnOutput(this, 'GatewayUrl', { value: `https://${config.domain.gateway}` });
  }
}
