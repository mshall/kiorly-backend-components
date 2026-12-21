/**
 * CLOSE-032 ENT-01 Marketing / Growth center (pure). No AI; surfaces unapproved live campaigns for operator review only.
 */
export type CampaignRow = {
  id: string;
  name: string;
  status: string;
  channel?: string | null;
  market?: string | null;
  startsAt?: Date | string | null;
  endsAt?: Date | string | null;
  approvedPayloadHash?: string | null;
};

const LIVE = new Set(['ACTIVE', 'SCHEDULED']);

export function isUnapprovedLiveCampaign(row: CampaignRow): boolean {
  if (!LIVE.has(String(row.status).toUpperCase())) return false;
  return !row.approvedPayloadHash?.trim();
}

export function marketingGuardSweep(rows: readonly CampaignRow[]) {
  const violations = rows.filter(isUnapprovedLiveCampaign).map((r) => ({
    campaignId: r.id,
    code: 'UNAPPROVED_LIVE' as const,
    status: r.status,
    name: r.name,
  }));
  return { violationCount: violations.length, violations };
}