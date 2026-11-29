/**
 * Single source of truth for where Seatlock runs.
 * Region roles are explained in docs/adr/0005-region-pair.md.
 */
export const config = {
  project: 'seatlock',
  account: '228873781549',
  /** Primary region: Mumbai. Global-ish resources (bootstrap, budgets view) live here. */
  primaryRegion: 'ap-south-1',
  /** The two regions that sell tickets (escrow pair). */
  sellingRegions: ['ap-south-1', 'ap-south-2'] as const,
  /** Regions running the booking service (Sprint 4: both selling regions). */
  bookingRegions: ['ap-south-1', 'ap-south-2'] as readonly string[],
  /**
   * Lease referee for the escrow protocol (docs/design.md §5.4): a single-region table in a
   * third region, so a partition between Mumbai and Hyderabad can never produce two owners.
   */
  witness: { region: 'ap-southeast-1', tableName: 'seatlock-witness' },
  domain: {
    zoneName: 'seatlock.link',
    hostedZoneId: 'Z06951741KFXMV0P5F9CT',
    /** Route 53 latency + health-checked name in front of both regions. */
    api: 'api.seatlock.link',
    /** Per-region names (direct calls, cross-region forwarding, health checks). */
    regionalApi: (label: string) => `api-${label}.seatlock.link`,
    /** Public CloudFront name. */
    public: 'tickets.seatlock.link',
    /** Mock payment gateway (single region, like an external provider). */
    gateway: 'gw.seatlock.link',
  },
  tableName: 'seatlock',
  secrets: {
    /** Root secret of the mock gateway (API key + webhook secret are derived). */
    gateway: 'seatlock/mockgw',
    /** Root secret for signing tickets (QR payloads). */
    tickets: 'seatlock/tickets',
    /** Waiting-room HMAC key (queue tickets + admission tokens); mirrored into CloudFront KVS. */
    admission: 'seatlock/admission',
  },
  edge: {
    kvsName: 'seatlock-admission',
  },
  /** Results bucket for load-test histories (lives in the data stack, survives teardowns). */
  resultsBucket: 'seatlock-results-228873781549',
  holdTtlSeconds: 300,
  /**
   * Per-stage API throttle. Low by default (cost guard for public endpoints); a load-test
   * session deploys with SEATLOCK_API_RATE / SEATLOCK_API_BURST and redeploys the default after.
   */
  apiThrottle: {
    rateLimit: Number(process.env.SEATLOCK_API_RATE ?? 50),
    burstLimit: Number(process.env.SEATLOCK_API_BURST ?? 100),
  },
  /** Max concurrent Lambda pollers per SQS consumer (webhook worker, gateway deliverer). */
  sqsMaxConcurrency: Number(process.env.SEATLOCK_SQS_CONCURRENCY ?? 2),
  /** Drill-only fault injection (src/chaos.ts). Session deploys only; never set in CI. */
  chaosEnabled: process.env.SEATLOCK_CHAOS === '1',
  github: {
    owner: 'Piyush-4007',
    repo: 'seatlock',
    /**
     * GitHub issues "immutable" OIDC subjects for this repo:
     * repo:<owner>@<ownerId>/<repo>@<repoId>:... Pinning the numeric IDs means a
     * re-created repo with the same name can't deploy. (gh api repos/<o>/<r>/actions/oidc/customization/sub)
     */
    ownerId: '146482787',
    repoId: '1472470124',
    branch: 'main',
    environment: 'prod',
  },
  /** CDK default bootstrap qualifier; the deploy role may only assume these roles. */
  cdkQualifier: 'hnb659fds',
  /**
   * Least-privilege deploys (docs/security.md §2). Both are customer-managed policies created
   * once by infra/bootstrap/harden.sh, before `cdk bootstrap`:
   *  - cfnExecPolicy replaces AdministratorAccess on the CDK CloudFormation execution role;
   *    it may only create roles that carry the boundary.
   *  - boundaryPolicy is the permissions boundary on EVERY role this app creates (app.ts).
   */
  cfnExecPolicy: 'seatlock-cfn-exec',
  boundaryPolicy: 'seatlock-boundary',
} as const;

export type SellingRegion = (typeof config.sellingRegions)[number];

/** Short, stable region label used in stack and resource names. */
export function regionLabel(region: string): string {
  const labels: Record<string, string> = {
    'ap-south-1': 'mum',
    'ap-south-2': 'hyd',
    'ap-southeast-1': 'sin',
    'us-east-1': 'use1',
  };
  const label = labels[region];
  if (!label) throw new Error(`No label configured for region ${region}`);
  return label;
}

/** The other selling region (escrow pair). */
export function peerRegion(region: string): string {
  const peer = config.sellingRegions.find((r) => r !== region);
  if (!peer || !config.sellingRegions.includes(region as SellingRegion)) {
    throw new Error(`${region} is not a selling region`);
  }
  return peer;
}
