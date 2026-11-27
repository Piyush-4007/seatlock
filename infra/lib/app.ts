import { App, Aspects, Tags } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { config, regionLabel } from './config.js';
import { BootstrapStack } from './stacks/bootstrap-stack.js';
import { DataStack } from './stacks/data-stack.js';
import { EdgeStack } from './stacks/edge-stack.js';
import { LoadRunnerStack } from './stacks/load-runner-stack.js';
import { MockGatewayStack } from './stacks/mock-gateway-stack.js';
import { RegionalStack } from './stacks/regional-stack.js';

export interface BuildOptions {
  version?: string;
  /** Run cdk-nag checks (on by default; tests can turn it off to inspect raw templates). */
  nag?: boolean;
}

/** Builds the whole Seatlock app. Shared by bin/seatlock.ts and the tests. */
export function buildApp(app: App, opts: BuildOptions = {}) {
  const version = opts.version ?? 'dev';

  Tags.of(app).add('project', config.project);

  const bootstrap = new BootstrapStack(app, 'Seatlock-Bootstrap', {
    env: { account: config.account, region: config.primaryRegion },
    description: 'Seatlock: GitHub OIDC deploy role (deployed manually once)',
  });

  const data = new DataStack(app, 'Seatlock-Data', {
    env: { account: config.account, region: config.primaryRegion },
    description: 'Seatlock: DynamoDB global table (retained, deletion-protected)',
  });

  const gateway = new MockGatewayStack(app, 'Seatlock-MockGateway', {
    env: { account: config.account, region: config.primaryRegion },
    description: 'Seatlock: mock payment gateway with fault injection (no real money)',
  });

  const regional = config.sellingRegions.map((region) => {
    const stack = new RegionalStack(app, `Seatlock-Regional-${regionLabel(region)}`, {
      env: { account: config.account, region },
      description: `Seatlock regional stack (${region})`,
      version,
      booking: config.bookingRegions.includes(region),
      gatewayUrlParam: gateway.apiUrlParam,
    });
    stack.addDependency(data);
    if (config.bookingRegions.includes(region)) stack.addDependency(gateway);
    return stack;
  });

  const edge = new EdgeStack(app, 'Seatlock-Edge', {
    env: { account: config.account, region: config.primaryRegion },
    description: 'Seatlock: CloudFront front door + edge admission check',
    apiUrlParam: '/seatlock/mum/api-url',
  });
  edge.addDependency(regional[0]!);

  // Test-only: k6 load generators. Deployed for a load-test session, destroyed after.
  const loadRunners = new LoadRunnerStack(app, 'Seatlock-LoadRunners', {
    env: { account: config.account, region: config.primaryRegion },
    description: 'Seatlock: TEST-ONLY k6 spot load generators (destroy after each session)',
    runners: Number(app.node.tryGetContext('runners') ?? 3),
  });
  loadRunners.addDependency(data);

  if (opts.nag ?? true) {
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));
  }

  return { bootstrap, data, gateway, regional, edge, loadRunners };
}
