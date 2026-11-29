import { CfnOutput, Stack, Tags, type StackProps } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { NagSuppressions } from 'cdk-nag';
import type { Construct } from 'constructs';
import { config } from '../config.js';

export const K6_VERSION = 'v2.4.0';

export interface LoadRunnerStackProps extends StackProps {
  runners: number;
  /** Start placing runners at this AZ index (dodge a zone that is out of capacity). */
  azOffset?: number;
  instanceType?: string;
  spot?: boolean;
}

/**
 * TEST-ONLY. k6 load generators on EC2 Spot (Graviton), driven by SSM Run Command
 * from loadtest/run.ts. No inbound ports, no NAT, public subnets only. Every
 * instance powers itself off after 2 hours (shutdown => terminate), so a forgotten
 * stack can't keep billing. Destroy the stack at the end of every session.
 */
export class LoadRunnerStack extends Stack {
  /** Fixed AZs: synth must never need an AWS lookup (CI synthesizes without credentials). */
  override get availabilityZones(): string[] {
    return ['ap-south-1a', 'ap-south-1b', 'ap-south-1c'];
  }

  constructor(scope: Construct, id: string, props: LoadRunnerStackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      ipAddresses: ec2.IpAddresses.cidr('10.77.0.0/16'),
      maxAzs: 3,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 }],
    });
    const sg = new ec2.SecurityGroup(this, 'RunnerSg', {
      vpc,
      description: 'k6 runners: egress only, no inbound',
      allowAllOutbound: true,
    });

    const role = new iam.Role(this, 'RunnerRole', {
      roleName: 'SeatlockLoadRunner',
      assumedBy: new iam.ServicePrincipal('ec2.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore')],
    });
    role.addToPolicy(
      new iam.PolicyStatement({
        sid: 'RunArtifacts',
        actions: ['s3:GetObject', 's3:PutObject'],
        resources: [`arn:aws:s3:::${config.resultsBucket}/runs/*`],
      }),
    );

    const userData = ec2.UserData.forLinux();
    userData.addCommands(
      'set -euxo pipefail',
      'shutdown -h +120 "seatlock load runner: 2 h safety limit"',
      // Install k6 from the official release, verified against the published checksums.
      'cd /tmp',
      `curl -fsSLO https://github.com/grafana/k6/releases/download/${K6_VERSION}/k6-${K6_VERSION}-linux-arm64.tar.gz`,
      `curl -fsSLO https://github.com/grafana/k6/releases/download/${K6_VERSION}/k6-${K6_VERSION}-checksums.txt`,
      `grep "k6-${K6_VERSION}-linux-arm64.tar.gz" k6-${K6_VERSION}-checksums.txt | sha256sum -c -`,
      `tar xzf k6-${K6_VERSION}-linux-arm64.tar.gz && install -m 0755 k6-${K6_VERSION}-linux-arm64/k6 /usr/local/bin/k6`,
      // Many concurrent connections per runner.
      'echo "* soft nofile 1048576" >> /etc/security/limits.conf; echo "* hard nofile 1048576" >> /etc/security/limits.conf',
      'sysctl -w net.ipv4.ip_local_port_range="1024 65535" net.ipv4.tcp_tw_reuse=1',
      'touch /var/run/k6-ready',
    );

    const template = new ec2.LaunchTemplate(this, 'RunnerTemplate', {
      launchTemplateName: 'seatlock-k6-runner',
      // -c runnerType=c6g.xlarge when c7g has no spot/on-demand capacity (seen 29 Nov in 1a+1b).
      instanceType: new ec2.InstanceType(props.instanceType ?? 'c7g.xlarge'),
      machineImage: ec2.MachineImage.latestAmazonLinux2023({
        cpuType: ec2.AmazonLinuxCpuType.ARM_64,
      }),
      role,
      securityGroup: sg,
      userData,
      // -c spot=false for runs that must not lose a runner midway (29 Nov: a spot runner was
      // reclaimed in the middle of a game day).
      spotOptions:
        props.spot === false
          ? undefined
          : {
              requestType: ec2.SpotRequestType.ONE_TIME,
              interruptionBehavior: ec2.SpotInstanceInterruption.TERMINATE,
            },
      instanceInitiatedShutdownBehavior: ec2.InstanceInitiatedShutdownBehavior.TERMINATE,
      requireImdsv2: true,
      // Public IP comes from the public subnet's map-on-launch; a NIC here would conflict with subnetId.
      blockDevices: [
        {
          deviceName: '/dev/xvda',
          volume: ec2.BlockDeviceVolume.ebs(16, { encrypted: true, deleteOnTermination: true }),
        },
      ],
    });

    const subnets = vpc.publicSubnets;
    for (let i = 0; i < props.runners; i++) {
      const inst = new ec2.CfnInstance(this, `Runner${i}`, {
        launchTemplate: {
          launchTemplateId: template.launchTemplateId!,
          version: template.latestVersionNumber,
        },
        subnetId: subnets[(i + (props.azOffset ?? 0)) % subnets.length]!.subnetId,
      });
      Tags.of(inst).add('seatlock-role', 'k6-runner');
      Tags.of(inst).add('Name', `seatlock-k6-${i}`);
    }

    new CfnOutput(this, 'RunnerTag', { value: 'seatlock-role=k6-runner' });

    NagSuppressions.addStackSuppressions(this, [
      {
        id: 'AwsSolutions-VPC7',
        reason:
          'Short-lived test VPC with no inbound access; flow logs would cost more than the test.',
      },
      {
        id: 'AwsSolutions-EC26',
        reason:
          'Root volume is encrypted via the launch template block device mapping (encrypted: true); nag only inspects the instance resource.',
      },
      { id: 'AwsSolutions-EC28', reason: 'Instances live < 2 h; basic monitoring is enough.' },
      {
        id: 'AwsSolutions-EC29',
        reason: 'Disposable spot runners must be terminable (they self-terminate after 2 h).',
      },
      {
        id: 'AwsSolutions-IAM4',
        reason: 'AmazonSSMManagedInstanceCore is the AWS-recommended policy for SSM Run Command.',
        appliesTo: ['Policy::arn:<AWS::Partition>:iam::aws:policy/AmazonSSMManagedInstanceCore'],
      },
      {
        id: 'AwsSolutions-IAM5',
        reason: 'Runners read/write only objects under runs/ in the results bucket.',
        appliesTo: [`Resource::arn:aws:s3:::${config.resultsBucket}/runs/*`],
      },
    ]);
  }
}
