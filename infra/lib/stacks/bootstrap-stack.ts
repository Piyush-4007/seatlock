import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';
import { config } from '../config.js';

/**
 * One-time stack, deployed by hand (not by CI): lets GitHub Actions deploy
 * Seatlock with short-lived OIDC credentials instead of access keys.
 *
 * The deploy role can do exactly one thing: assume the CDK bootstrap roles
 * (cdk-<qualifier>-deploy/file-publishing/lookup/...). All real permissions
 * come from those roles, so CI never holds broad rights directly.
 */
export class BootstrapStack extends Stack {
  public readonly deployRole: iam.Role;

  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, props);

    const provider = new iam.OidcProviderNative(this, 'GitHubOidc', {
      url: 'https://token.actions.githubusercontent.com',
      clientIds: ['sts.amazonaws.com'],
    });

    const { owner, ownerId, repo, repoId, branch, environment } = config.github;
    const subject = `repo:${owner}@${ownerId}/${repo}@${repoId}`;
    this.deployRole = new iam.Role(this, 'GitHubDeployRole', {
      roleName: 'SeatlockGitHubDeploy',
      description: 'Assumed by GitHub Actions (OIDC) to run cdk deploy for Seatlock',
      maxSessionDuration: undefined,
      assumedBy: new iam.WebIdentityPrincipal(provider.oidcProviderArn, {
        StringEquals: {
          'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
        },
        StringLike: {
          // Only main-branch pushes and the protected "prod" environment can deploy.
          'token.actions.githubusercontent.com:sub': [
            `${subject}:ref:refs/heads/${branch}`,
            `${subject}:environment:${environment}`,
          ],
        },
      }),
    });

    this.deployRole.addToPolicy(
      new iam.PolicyStatement({
        sid: 'AssumeCdkBootstrapRolesOnly',
        actions: ['sts:AssumeRole', 'sts:TagSession'],
        resources: [`arn:aws:iam::${this.account}:role/cdk-${config.cdkQualifier}-*`],
      }),
    );

    NagSuppressions.addResourceSuppressions(
      this.deployRole,
      [
        {
          id: 'AwsSolutions-IAM5',
          reason:
            'Wildcard is limited to the CDK bootstrap roles of this account (one per region/purpose); listing each ARN would break on every new region.',
        },
      ],
      true,
    );

    new CfnOutput(this, 'DeployRoleArn', { value: this.deployRole.roleArn });
  }
}
