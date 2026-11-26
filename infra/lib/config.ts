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
} as const;

export type SellingRegion = (typeof config.sellingRegions)[number];

/** Short, stable region label used in stack and resource names. */
export function regionLabel(region: string): string {
  const labels: Record<string, string> = {
    'ap-south-1': 'mum',
    'ap-south-2': 'hyd',
  };
  const label = labels[region];
  if (!label) throw new Error(`No label configured for region ${region}`);
  return label;
}
