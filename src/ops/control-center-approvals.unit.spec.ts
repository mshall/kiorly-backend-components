import { describe, expect, it } from '@jest/globals';
import {
  actionsForActor,
  ageSeconds,
  campaignApprovalItem,
  flagItem,
  isSelfApprover,
  jitItem,
  partnerItem,
  planProposalItem,
  seoVersionItem,
} from './control-center-approvals';

describe('Control Center actionable approvals helpers', () => {
  const now = new Date('2026-12-13T01:00:00.000Z');

  it('ageSeconds floors to whole seconds and never goes negative', () => {
    expect(ageSeconds('2026-12-13T00:59:00.000Z', now)).toBe(60);
    expect(ageSeconds(new Date('2026-12-13T02:00:00.000Z'), now)).toBe(0);
    expect(ageSeconds('not-a-date', now)).toBe(0);
  });

  it('blocks self-approval and keeps withdraw for the maker', () => {
    expect(isSelfApprover('alice', 'alice')).toBe(true);
    expect(isSelfApprover('alice', 'bob')).toBe(false);
    expect(isSelfApprover(null, 'bob')).toBe(false);
    expect(actionsForActor(['approve', 'reject', 'withdraw'], 'alice', 'alice')).toEqual(['reject', 'withdraw']);
    expect(actionsForActor(['approve', 'reject', 'withdraw'], 'alice', 'bob')).toEqual(['approve', 'reject']);
  });

  it('binds flag / partner / plan / seo / campaign rows to exact domain decide paths', () => {
    const flag = flagItem({
      id: 'fcr1', flagKey: 'kiorex.demo', scope: 'GLOBAL', scopeId: '', requestedBy: 'alice', createdAt: '2026-12-13T00:00:00.000Z',
    }, now);
    expect(flag.type).toBe('flag_request');
    expect(flag.decide.paths.approve).toBe('admin/flags/requests/fcr1/approve');
    expect(flag.ageSeconds).toBe(3600);

    const partner = partnerItem({
      id: 'pc_1', kind: 'CLINIC', name: 'Demo Clinic', market: 'EG', requestedBy: 'ops1', updatedAt: '2026-12-13T00:30:00.000Z',
    }, now);
    expect(partner.decide.paths.reject).toBe('admin/onboarding/partners/pc_1/reject');
    expect(partner.decide.rejectNeedsReason).toBe(true);
    expect(partner.to).toBe('/partner-onboarding/pc_1');

    const plan = planProposalItem({
      id: 'kpp_1', product: 'CLINIC', planKey: 'PRO', marketCode: 'EG', interval: 'MONTHLY',
      amount: '999', currency: 'EGP', proposedBy: 'biz', proposedAt: '2026-12-12T01:00:00.000Z',
    }, now);
    expect(plan.actions).toContain('withdraw');
    expect(plan.decide.paths.approve).toBe('admin/kiorly-plans/proposals/kpp_1/approve');

    const seo = seoVersionItem({
      id: 'sv1', surface: 'kiorly-marketplace', section: 'ROBOTS', version: 3, createdBy: 'seo', createdAt: '2026-12-13T00:50:00.000Z',
    }, now);
    expect(seo.decide.paths.withdraw).toBe('admin/seo-settings/kiorly-marketplace/versions/sv1/withdraw');

    const camp = campaignApprovalItem({
      id: 'ga1', campaignId: 'gc1', kind: 'ACTIVATE', requestedBy: 'growth', requestedAt: '2026-12-13T00:40:00.000Z',
      snapshotHash: 'abc', campaign: { name: 'Winter', market: 'EG', key: 'winter' },
    }, now);
    expect(camp.workspace).toBe('marketplace');
    expect(camp.to).toBe('/growth/approvals');
    expect(camp.decide.body).toEqual({ snapshotHash: 'abc' });
    expect(camp.decide.paths.approve).toBe('admin/growth/campaigns/approvals/ga1/decide');

    const jit = jitItem({
      id: 'jit_1',
      granteeSub: 'staff_2',
      requestedBy: 'owner_1',
      requestedRoles: ['marketplace_super_admin'],
      reason: 'incident response cover',
      scopeMarket: 'EG',
      scopeProduct: 'marketplace',
      createdAt: '2026-12-13T00:20:00.000Z',
    }, now);
    expect(jit.type).toBe('jit');
    expect(jit.workspace).toBe('global');
    expect(jit.to).toBe('/control-center/jit');
    expect(jit.decide.rejectNeedsReason).toBe(true);
    expect(jit.decide.paths.approve).toBe('admin/internal/control-center/jit/jit_1/approve');
    expect(jit.decide.paths.reject).toBe('admin/internal/control-center/jit/jit_1/reject');
    expect(jit.decide.paths.withdraw).toBe('admin/internal/control-center/jit/jit_1/cancel');
  });
});
