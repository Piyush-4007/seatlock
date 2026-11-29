import { App, Aspects, Tags } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { config, regionLabel } from './config.js';
import { BootstrapStack } from './stacks/bootstrap-stack.js';
import { DataStack } from './stacks/data-stack.js';
import { EdgeCertStack } from './stacks/edge-cert-stack.js';
import { EdgeStack } from './stacks/edge-stack.js';
import { LoadRunnerStack } from './stacks/load-runner-stack.js';
import { MockGatewayStack } from './stacks/mock-gateway-stack.js';
import { B3Stack } from './stacks/b3-stack.js';
import { ChaosStack } from './stacks/chaos-stack.js';
import { RegionalStack } from './stacks/regional-stack.js';
import { WitnessStack } from './stacks/witness-stack.js';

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

  const witness = new WitnessStack(app, 'Seatlock-Witness', {
    env: { account: config.account, region: config.witness.region },
    description: 'Seatlock: escrow lease referee (third region)',
  });
  for (const r of regional) r.addDependency(witness);

  const edgeCert = new EdgeCertStack(app, 'Seatlock-EdgeCert', {
    env: { account: config.account, region: 'us-east-1' },
    description: 'Seatlock: CloudFront certificate (must be us-east-1)',
    crossRegionReferences: true,
  });
  const edge = new EdgeStack(app, 'Seatlock-Edge', {
    env: { account: config.account, region: config.primaryRegion },
    description: 'Seatlock: CloudFront front door + edge admission check',
    certificate: edgeCert.certificate,
    crossRegionReferences: true,
  });
  for (const r of regional) edge.addDependency(r);

  // Test-only: k6 load generators. Deployed for a load-test session, destroyed after.
  const loadRunners = new LoadRunnerStack(app, 'Seatlock-LoadRunners', {
    env: { account: config.account, region: config.primaryRegion },
    description: 'Seatlock: TEST-ONLY k6 spot load generators (destroy after each session)',
    runners: Number(app.node.tryGetContext('runners') ?? 3),
    azOffset: Number(app.node.tryGetContext('azOffset') ?? 0),
    instanceType: app.node.tryGetContext('runnerType') as string | undefined,
    spot: String(app.node.tryGetContext('spot') ?? 'true') !== 'false',
  });
  loadRunners.addDependency(data);

  // Test-only: FIS experiment (pause replication into Mumbai; FIS isn't offered in
  // Hyderabad, ap-south-2). Drill sessions only.
  const chaos = new ChaosStack(app, 'Seatlock-Chaos', {
    env: { account: config.account, region: config.primaryRegion },
    description: 'Seatlock: TEST-ONLY AWS FIS experiment templates (destroy after each session)',
  });
  chaos.addDependency(data);

  // Test-only baseline B3: MRSC table (Mumbai + Singapore, Tokyo witness) + seat-claim APIs.
  const b3 = new B3Stack(app, 'Seatlock-B3', {
    env: { account: config.account, region: config.primaryRegion },
    description: 'Seatlock: TEST-ONLY baseline B3 (MRSC table + APIs), destroy after the benchmark',
    throttle: config.apiThrottle,
  });

  if (opts.nag ?? true) {
    Aspects.of(app).add(new AwsSolutionsChecks({ verbose: true }));
  }

  return { bootstrap, data, gateway, regional, witness, edgeCert, edge, loadRunners, chaos, b3 };
}
