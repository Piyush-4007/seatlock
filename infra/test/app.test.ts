import { App, Aspects } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';

function build() {
  const app = new App();
  const stacks = buildApp(app, { version: 'test', nag: false });
  return { app, ...stacks };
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
    const policies = t.findResources('AWS::IAM::Policy');
    const statements = Object.values(policies).flatMap(
      (p) =>
        (p as { Properties: { PolicyDocument: { Statement: unknown[] } } }).Properties
          .PolicyDocument.Statement,
    );
    expect(statements).toEqual([
      {
        Sid: 'AssumeCdkBootstrapRolesOnly',
        Effect: 'Allow',
        Action: ['sts:AssumeRole', 'sts:TagSession'],
        Resource: 'arn:aws:iam::228873781549:role/cdk-hnb659fds-*',
      },
    ]);
  });
});

describe('regional stacks', () => {
  it('deploys one stack per selling region with a version marker', () => {
    const { regional } = build();
    expect(regional.map((s) => s.region)).toEqual(['ap-south-1', 'ap-south-2']);
    for (const stack of regional) {
      Template.fromStack(stack).hasResourceProperties('AWS::SSM::Parameter', {
        Value: 'test',
      });
    }
  });

  it('tags every stack with project=seatlock', () => {
    const { regional } = build();
    Template.fromStack(regional[0]!).hasResourceProperties('AWS::SSM::Parameter', {
      Tags: { project: 'seatlock' },
    });
  });
});

describe('cdk-nag (AwsSolutions)', () => {
  it('reports no unsuppressed errors on any stack', () => {
    const app = new App();
    const { bootstrap, regional } = buildApp(app, { version: 'test', nag: false });
    Aspects.of(app).add(new AwsSolutionsChecks());
    for (const stack of [bootstrap, ...regional]) {
      const errors = Annotations.fromStack(stack).findError(
        '*',
        Match.stringLikeRegexp('AwsSolutions-.*'),
      );
      expect(errors.map((e) => e.entry.data)).toEqual([]);
    }
  });
});
