import { describe, expect, it } from '@jest/globals';
import {
  eventVisibleToCaller,
  inferAuditWorkspace,
  isControlCenterAuditRow,
  normalizeAuditCenterFilters,
  projectAuditEvent,
  redactAuditMetadata,
} from './control-center-audit-center';

describe('control-center-audit-center', () => {
  it('recognizes CC-relevant actions and resources', () => {
    expect(isControlCenterAuditRow({ action: 'auth.denied.FORBIDDEN_WORKSPACE', resource: 'control-center-auth' })).toBe(true);
    expect(isControlCenterAuditRow({ action: 'internal.jit_granted', resource: 'control-center' })).toBe(true);
    expect(isControlCenterAuditRow({ action: 'audit.seal', resource: 'AuditChainCheckpoint' })).toBe(true);
    expect(isControlCenterAuditRow({ action: 'rx.verify', resource: 'SharedRecord' })).toBe(false);
  });

  it('redacts clinical / free-text metadata keys (allow-list)', () => {
    const out = redactAuditMetadata({
      code: 'FORBIDDEN_COUNTRY',
      path: 'admin/bookings',
      market: 'EG',
      patientName: 'secret',
      diagnosis: 'should drop',
      note: 'free text',
      roles: ['ops_admin'],
      long: 'x'.repeat(200),
      outcome: 'DENIED',
      correlationId: 'corr_1',
    });
    expect(out).toEqual({
      code: 'FORBIDDEN_COUNTRY',
      path: 'admin/bookings',
      market: 'EG',
      roles: ['ops_admin'],
      outcome: 'DENIED',
      correlationId: 'corr_1',
    });
    expect(out).not.toHaveProperty('patientName');
    expect(out).not.toHaveProperty('diagnosis');
    expect(out).not.toHaveProperty('note');
    expect(out).not.toHaveProperty('long');
  });

  it('scopes events by caller workspace (deny cross-scope)', () => {
    const mx = {
      action: 'internal.marketplace.flag_toggle',
      resource: 'control-center',
      metadata: { workspace: 'marketplace', market: 'EG' },
    };
    const biz = {
      action: 'internal.business.plan_price',
      resource: 'control-center',
      metadata: { workspace: 'business', market: 'EG' },
    };
    const shared = {
      action: 'auth.denied.FORBIDDEN_ROLE',
      resource: 'control-center-auth',
      metadata: { path: 'admin/bookings', market: 'EG' },
    };

    expect(inferAuditWorkspace(mx)).toBe('marketplace');
    expect(inferAuditWorkspace(biz)).toBe('business');
    expect(inferAuditWorkspace(shared)).toBe('shared');

    expect(eventVisibleToCaller(mx, ['marketplace'], ['EG'])).toBe(true);
    expect(eventVisibleToCaller(mx, ['business'], ['EG'])).toBe(false);
    expect(eventVisibleToCaller(biz, ['marketplace'], ['EG'])).toBe(false);
    expect(eventVisibleToCaller(biz, ['business'], ['EG'])).toBe(true);
    expect(eventVisibleToCaller(shared, ['marketplace'], ['EG'])).toBe(true);
    expect(eventVisibleToCaller(shared, ['business'], ['EG'])).toBe(true);
    expect(eventVisibleToCaller(mx, ['global'], ['EG'])).toBe(true);
  });

  it('denies events outside allowed markets', () => {
    const sa = {
      action: 'auth.denied.FORBIDDEN_COUNTRY',
      resource: 'control-center-auth',
      metadata: { market: 'SA', code: 'FORBIDDEN_COUNTRY' },
    };
    expect(eventVisibleToCaller(sa, ['global', 'marketplace'], ['EG'])).toBe(false);
    expect(eventVisibleToCaller(sa, ['global'], ['EG', 'SA'])).toBe(true);
  });

  it('projects actor/action/outcome/route/correlation without raw clinical payload', () => {
    const projected = projectAuditEvent({
      id: 'a1',
      actor: 'user_sub',
      action: 'auth.denied.FORBIDDEN_WORKSPACE',
      resource: 'control-center-auth',
      resourceId: 'admin/bookings',
      metadata: {
        code: 'FORBIDDEN_WORKSPACE',
        path: 'admin/bookings',
        workspace: 'marketplace',
        correlationId: 'c1',
        patientId: 'p_secret',
      },
      createdAt: new Date('2026-12-12T12:00:00.000Z'),
    });
    expect(projected.actor).toBe('user_sub');
    expect(projected.action).toBe('auth.denied.FORBIDDEN_WORKSPACE');
    expect(projected.outcome).toBe('FORBIDDEN_WORKSPACE');
    expect(projected.route).toBe('admin/bookings');
    expect(projected.correlationId).toBe('c1');
    expect(projected.workspace).toBe('marketplace');
    expect(projected.metadata).not.toHaveProperty('patientId');
  });

  it('normalizes filters with safe bounds', () => {
    expect(normalizeAuditCenterFilters({ take: 999 }).take).toBe(200);
    expect(normalizeAuditCenterFilters({ take: 0 }).take).toBe(1);
    expect(normalizeAuditCenterFilters({ action: '  internal.  ', actor: '  u1  ' })).toMatchObject({
      actionPrefix: 'internal.',
      actor: 'u1',
    });
  });
});
