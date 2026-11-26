import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';

export interface ThrottledApiProps {
  apiName: string;
  accessLogGroupName: string;
  throttle: { rateLimit: number; burstLimit: number };
  handler: IFunction;
  routes: [apigw.HttpMethod, string][];
  authReason: string;
  /** Construct id for the access-log group; keep stable for already-deployed APIs. */
  accessLogGroupId?: string;
}

/** HTTP API with one Lambda integration, a throttled $default stage and JSON access logs. */
export function throttledHttpApi(
  scope: Construct,
  id: string,
  p: ThrottledApiProps,
): apigw.HttpApi {
  const api = new apigw.HttpApi(scope, id, { apiName: p.apiName, createDefaultStage: false });
  const stage = api.addStage('PublicStage', {
    stageName: '$default',
    autoDeploy: true,
    throttle: p.throttle,
  });
  const accessLogs = new logs.LogGroup(scope, p.accessLogGroupId ?? `${id}AccessLogs`, {
    logGroupName: p.accessLogGroupName,
    retention: logs.RetentionDays.TWO_WEEKS,
  });
  (stage.node.defaultChild as apigw.CfnStage).accessLogSettings = {
    destinationArn: accessLogs.logGroupArn,
    format: JSON.stringify({
      requestId: '$context.requestId',
      ip: '$context.identity.sourceIp',
      route: '$context.routeKey',
      status: '$context.status',
      latencyMs: '$context.responseLatency',
      integrationLatencyMs: '$context.integrationLatency',
    }),
  };
  const integration = new HttpLambdaIntegration(`${id}Integration`, p.handler);
  for (const [method, path] of p.routes) api.addRoutes({ path, methods: [method], integration });
  NagSuppressions.addResourceSuppressions(
    api,
    [{ id: 'AwsSolutions-APIG4', reason: p.authReason }],
    true,
  );
  return api;
}
