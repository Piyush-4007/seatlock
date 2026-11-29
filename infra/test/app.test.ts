import { App, Aspects } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';

/** Skip esbuild bundling in unit tests; `pnpm synth` and CI deploys still bundle. */
const newApp = () => new App({ context: { 'aws:cdk:bundling-stacks': [] } });

function build() {
  const app = newApp();
  const stacks = buildApp(app, { version: 'test', nag: false });
  return { app, ...stacks };
}

type PolicyStatement = { Sid?: string; Action: string | string[]; Resource: unknown };
function statements(t: Template): PolicyStatement[] {
  return Object.values(t.findResources('AWS::IAM::Policy')).flatMap(
    (p) =>
      (p as { Properties: { PolicyDocument: { Statement: PolicyStatement[] } } }).Properties
        .PolicyDocument.Statement,
  );
}

describe('GitHub OIDC deploy role', () => {
  const { bootstrap } = build();
  const t = Template.fromStack(bootstrap);

  it('trusts only main branch and the prod environment of the Seatlock repo', () => {
    t.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'SeatlockGitHubDeploy',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: { 'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com' },
              StringLike: {
                'token.actions.githubusercontent.com:sub': [
                  'repo:Piyush-4007@146482787/seatlock@1472470124:ref:refs/heads/main',
                  'repo:Piyush-4007@146482787/seatlock@1472470124:environment:prod',
                ],
              },
            },
          }),
        ],
      },
    });
  });

  it('can do nothing except assume the CDK bootstrap roles', () => {
    expect(statements(t)).toEqual([
      {
        Sid: 'AssumeCdkBootstrapRolesOnly',
        Effect: 'Allow',
        Action: ['sts:AssumeRole', 'sts:TagSession'],
        Resource: 'arn:aws:iam::228873781549:role/cdk-hnb659fds-*',
      },
    ]);
  });
});

describe('data stack', () => {
  const { data } = build();
  const t = Template.fromStack(data);

  it('is an on-demand global table with PITR, TTL, deletion protection and the expiry index', () => {
    t.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      TableName: 'seatlock',
      BillingMode: 'PAY_PER_REQUEST',
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      GlobalSecondaryIndexes: [
        Match.objectLike({ IndexName: 'gsi1', Projection: { ProjectionType: 'KEYS_ONLY' } }),
      ],
      // Every replica (Mumbai and Hyderabad) is deletion-protected with point-in-time recovery.
      Replicas: ['ap-south-2', 'ap-south-1'].map((Region) =>
        Match.objectLike({
          Region,
          DeletionProtectionEnabled: true,
          PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
        }),
      ),
    });
  });

  it('is retained if the stack is deleted', () => {
    t.hasResource('AWS::DynamoDB::GlobalTable', { DeletionPolicy: 'Retain' });
  });
});

describe('regional stacks', () => {
  it('one stack per selling region with a version marker', () => {
    const { regional } = build();
    expect(regional.map((s) => s.region)).toEqual(['ap-south-1', 'ap-south-2']);
    for (const stack of regional) {
      Template.fromStack(stack).hasResourceProperties('AWS::SSM::Parameter', {
        Name: Match.stringLikeRegexp('/seatlock/(mum|hyd)/version'),
        Value: 'test',
      });
    }
  });

  it('both selling regions run the full booking service + lease watchdog', () => {
    const { regional } = build();
    for (const t of regional.map((s) => Template.fromStack(s))) {
      t.resourceCountIs('AWS::Lambda::Function', 6); // api, worker, refund task, sweeper, lease, reconciler
      t.resourceCountIs('AWS::ApiGatewayV2::Api', 1);
      t.resourceCountIs('AWS::Scheduler::Schedule', 3); // sweeper, lease, reconciler
      t.resourceCountIs('AWS::StepFunctions::StateMachine', 1);
      t.resourceCountIs('AWS::ApiGatewayV2::DomainName', 2); // api.seatlock.link + api-<label>
      t.resourceCountIs('AWS::Route53::HealthCheck', 1);
    }
  });

  it('api.seatlock.link is a health-checked latency record per region', () => {
    for (const st of build().regional) {
      Template.fromStack(st).hasResourceProperties('AWS::Route53::RecordSet', {
        Name: 'api.seatlock.link.',
        Type: 'A',
        Region: st.region,
        SetIdentifier: st.region,
        HealthCheckId: Match.anyValue(),
      });
    }
  });

  it('escrow env: each region knows its peer and the witness', () => {
    const [mum, hyd] = build().regional.map((s) => Template.fromStack(s));
    mum!.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'seatlock-mum-api',
      Environment: {
        Variables: Match.objectLike({
          MULTI_REGION: 'true',
          PEER_REGION: 'ap-south-2',
          PEER_API_URL: 'https://api-hyd.seatlock.link',
          WITNESS_REGION: 'ap-southeast-1',
        }),
      },
    });
    hyd!.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: 'seatlock-hyd-api',
      Environment: {
        Variables: Match.objectLike({
          PEER_REGION: 'ap-south-1',
          PEER_API_URL: 'https://api-mum.seatlock.link',
        }),
      },
    });
  });

  it('refund workflow is a Standard state machine with full logging and tracing', () => {
    const mum = Template.fromStack(build().regional[0]!);
    mum.hasResourceProperties('AWS::StepFunctions::StateMachine', {
      StateMachineType: 'STANDARD',
      TracingConfiguration: { Enabled: true },
      LoggingConfiguration: Match.objectLike({ Level: 'ALL' }),
    });
  });

  it('webhook intake queue is encrypted, TLS-only, with a DLQ', () => {
    const mum = Template.fromStack(build().regional[0]!);
    mum.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: 'seatlock-mum-webhooks',
      SqsManagedSseEnabled: true,
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 20 }),
    });
    mum.hasResourceProperties('AWS::SQS::QueuePolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          }),
        ]),
      },
    });
  });

  it('alarms exist for every money invariant', () => {
    const mum = Template.fromStack(build().regional[0]!);
    for (const n of ['ReconOrphans', 'ReconDoubleCharges', 'SweepErrors', 'WebhooksUnmatched']) {
      mum.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: `seatlock-mum-${n}` });
    }
  });

  it('all Lambdas are Node 24 on ARM64 with X-Ray tracing', () => {
    const mum = Template.fromStack(build().regional[0]!);
    mum.allResourcesProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      TracingConfig: { Mode: 'Active' },
    });
  });

  it('table access is least-privilege: no Scan, no wildcard table actions', () => {
    const mum = Template.fromStack(build().regional[0]!);
    const ddb = statements(mum).filter((s) =>
      [s.Action].flat().some((a) => a.startsWith('dynamodb:')),
    );
    expect(ddb.length).toBeGreaterThan(0);
    for (const s of ddb) {
      const actions = [s.Action].flat();
      expect(actions).not.toContain('dynamodb:Scan');
      expect(actions).not.toContain('dynamodb:*');
      expect(JSON.stringify(s.Resource)).toContain('table/seatlock');
    }
    // Only the sweeper may query the expiry index.
    const indexStatements = ddb.filter((s) => JSON.stringify(s.Resource).includes('/index/'));
    expect(indexStatements.map((s) => s.Sid)).toEqual(['QueryExpiryIndex']);
  });

  it('the API stage is throttled and access-logged', () => {
    const mum = Template.fromStack(build().regional[0]!);
    mum.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      DefaultRouteSettings: Match.objectLike({
        ThrottlingRateLimit: 50,
        ThrottlingBurstLimit: 100,
      }),
      AccessLogSettings: Match.objectLike({ DestinationArn: Match.anyValue() }),
    });
  });

  it('the sweeper runs every minute', () => {
    const mum = Template.fromStack(build().regional[0]!);
    mum.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'rate(1 minute)',
    });
  });
});

describe('cdk-nag (AwsSolutions)', () => {
  it('reports no unsuppressed errors on any stack', () => {
    const app = newApp();
    const { bootstrap, data, gateway, regional, edge, loadRunners, chaos, b3, audit } = buildApp(
      app,
      {
        version: 'test',
        nag: false,
      },
    );
    Aspects.of(app).add(new AwsSolutionsChecks());
    for (const stack of [
      bootstrap,
      data,
      gateway,
      ...regional,
      edge,
      loadRunners,
      chaos,
      b3,
      audit,
    ]) {
      const errors = Annotations.fromStack(stack).findError(
        '*',
        Match.stringLikeRegexp('AwsSolutions-.*'),
      );
      expect(errors.map((e) => `${e.id}: ${String(e.entry.data)}`)).toEqual([]);
    }
  });
});

describe('least-privilege deploys (security.md §2)', () => {
  it('every IAM role in every stack carries the seatlock-boundary permissions boundary', () => {
    const app = newApp();
    const stacks = buildApp(app, { version: 'test', nag: false });
    const all = Object.values(stacks).flatMap((s) => (Array.isArray(s) ? s : [s]));
    let roles = 0;
    for (const stack of all) {
      for (const [id, r] of Object.entries(
        Template.fromStack(stack).findResources('AWS::IAM::Role'),
      )) {
        roles++;
        const pb = (r as { Properties: { PermissionsBoundary?: { 'Fn::Sub': string } } }).Properties
          .PermissionsBoundary;
        expect(pb?.['Fn::Sub'], `${stack.stackName}/${id}`).toMatch(/:policy\/seatlock-boundary$/);
      }
    }
    // includes CDK's cross-region-reference custom resource roles (Edge, EdgeCert)
    expect(roles).toBeGreaterThanOrEqual(29);
  });
});

describe('synth needs no AWS credentials', () => {
  it('no stack depends on a context lookup (AZs, VPCs, AMIs...)', () => {
    const app = newApp();
    buildApp(app, { version: 'test', nag: false });
    const missing = app.synth().manifest.missing ?? [];
    expect(missing.map((m) => m.key)).toEqual([]);
  });
});
