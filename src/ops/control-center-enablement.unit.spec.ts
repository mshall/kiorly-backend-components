import { describe, expect, it } from '@jest/globals';
import { ApiError } from '../common/errors';
import {
  CONTROL_CENTER_CAPABILITY_ENV,
  controlCenterCapabilityDenial,
  controlCenterCapabilityEnabled,
  controlCenterEnabled,
  controlCenterEnablement,
} from './control-center-enablement';
import { assertControlCenterCapability } from './control-center-enablement-guard';
import {
  isControlCenterAdminWriteAction,
  isControlCenterElevationAction,
  isControlCenterFinancialMutationAction,
  isControlCenterKillSwitchPath,
} from './control-center-ao';

describe('controlCenterEnablement', () => {
  it('defaults ON for every env (kill switch is explicit false)', () => {
    expect(controlCenterEnabled({})).toBe(true);
    expect(controlCenterEnabled({ CONTROL_CENTER_ENABLED: 'true' })).toBe(true);
    expect(controlCenterEnabled({ CONTROL_CENTER_ENABLED: 'false' })).toBe(false);
    expect(controlCenterEnabled({ CONTROL_CENTER_ENABLED: '0' })).toBe(false);
    expect(isControlCenterKillSwitchPath('admin/internal/control-center/jit')).toBe(true);
    expect(isControlCenterKillSwitchPath('admin/internal/me')).toBe(false);
    expect(isControlCenterKillSwitchPath('admin/internal/dashboards/finance')).toBe(true);
    expect(isControlCenterKillSwitchPath('admin/bookings')).toBe(false);
    const e = controlCenterEnablement({});
    expect(e.enabled).toBe(true);
    expect(e.defaultOn).toBe(true);
    expect(e.environments).toEqual(expect.arrayContaining(['test', 'pilot', 'prod']));
  });

  it('exposes four independent capabilities, all default ON', () => {
    const e = controlCenterEnablement({});
    expect(e.shell).toBe(true);
    expect(e.adminWrites).toBe(true);
    expect(e.elevation).toBe(true);
    expect(e.financialMutations).toBe(true);
    expect(e.killSwitches.shell).toBe('CONTROL_CENTER_ENABLED=false');
    expect(e.killSwitches.adminWrites).toBe('CONTROL_CENTER_ADMIN_WRITES_ENABLED=false');
    expect(e.killSwitches.elevation).toBe('CONTROL_CENTER_ELEVATION_ENABLED=false');
    expect(e.killSwitches.financialMutations).toBe('CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED=false');
    expect(e.excludes).toEqual(
      expect.arrayContaining(['patient bookings', 'standalone Business clinical ops', 'live Pay / Gate D']),
    );
  });

  it('finer switches flip independently of shell', () => {
    const shellOnWritesOff = {
      CONTROL_CENTER_ENABLED: 'true',
      CONTROL_CENTER_ADMIN_WRITES_ENABLED: 'false',
      CONTROL_CENTER_ELEVATION_ENABLED: 'true',
      CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED: 'true',
    };
    expect(controlCenterCapabilityEnabled('shell', shellOnWritesOff)).toBe(true);
    expect(controlCenterCapabilityEnabled('adminWrites', shellOnWritesOff)).toBe(false);
    expect(controlCenterCapabilityEnabled('elevation', shellOnWritesOff)).toBe(true);

    const elevationOff = { CONTROL_CENTER_ELEVATION_ENABLED: 'off' };
    expect(controlCenterCapabilityEnabled('elevation', elevationOff)).toBe(false);
    expect(controlCenterCapabilityEnabled('shell', elevationOff)).toBe(true);

    const financialOff = { CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED: '0' };
    expect(controlCenterCapabilityEnabled('financialMutations', financialOff)).toBe(false);
    expect(controlCenterCapabilityEnabled('adminWrites', financialOff)).toBe(true);
  });

  it('controlCenterCapabilityDenial returns FEATURE_DISABLED descriptor exactly when off', () => {
    expect(controlCenterCapabilityDenial('adminWrites', {})).toBeNull();
    expect(controlCenterCapabilityDenial('adminWrites', { CONTROL_CENTER_ADMIN_WRITES_ENABLED: 'false' })).toEqual({
      code: 'FEATURE_DISABLED',
      key: CONTROL_CENTER_CAPABILITY_ENV.adminWrites,
      scope: 'env',
      capability: 'adminWrites',
      message: 'Control Center adminWrites is disabled by CONTROL_CENTER_ADMIN_WRITES_ENABLED=false',
    });
    expect(controlCenterCapabilityDenial('elevation', { CONTROL_CENTER_ELEVATION_ENABLED: 'false' })?.key).toBe(
      'CONTROL_CENTER_ELEVATION_ENABLED',
    );
    expect(
      controlCenterCapabilityDenial('financialMutations', { CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED: 'false' })?.key,
    ).toBe('CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED');
    expect(controlCenterCapabilityDenial('shell', { CONTROL_CENTER_ENABLED: 'false' })?.key).toBe('CONTROL_CENTER_ENABLED');
  });

  it('classifies admin-write / elevation / financial actions without bricking product paths', () => {
    expect(isControlCenterAdminWriteAction('POST', 'admin/internal/control-center/support-tickets')).toBe(true);
    expect(isControlCenterAdminWriteAction('PATCH', 'admin/internal/control-center/support-tickets/abc')).toBe(true);
    expect(isControlCenterAdminWriteAction('GET', 'admin/internal/control-center/support-tickets')).toBe(false);
    expect(isControlCenterAdminWriteAction('POST', 'admin/internal/control-center/commercial-simulate')).toBe(false);
    expect(isControlCenterAdminWriteAction('POST', 'admin/bookings')).toBe(false);

    expect(isControlCenterElevationAction('POST', 'admin/internal/control-center/jit')).toBe(true);
    expect(isControlCenterElevationAction('POST', 'admin/internal/control-center/jit/requests')).toBe(true);
    expect(isControlCenterElevationAction('POST', 'admin/internal/control-center/jit/g1/approve')).toBe(true);
    expect(isControlCenterElevationAction('POST', 'admin/internal/control-center/jit/g1/activate')).toBe(true);
    expect(isControlCenterElevationAction('POST', 'admin/internal/control-center/jit/g1/revoke')).toBe(false);
    expect(isControlCenterElevationAction('POST', 'admin/internal/control-center/jit/g1/reject')).toBe(false);
    expect(isControlCenterElevationAction('POST', 'admin/internal/control-center/jit/g1/cancel')).toBe(false);
    expect(isControlCenterElevationAction('GET', 'admin/internal/control-center/jit')).toBe(false);
    expect(isControlCenterAdminWriteAction('POST', 'admin/internal/control-center/jit')).toBe(false);
    expect(isControlCenterAdminWriteAction('POST', 'admin/internal/control-center/jit/requests')).toBe(false);

    expect(isControlCenterFinancialMutationAction('POST', 'admin/internal/control-center/commercial-simulate')).toBe(false);
    expect(isControlCenterFinancialMutationAction('POST', 'admin/internal/control-center/commercial/apply')).toBe(true);
    expect(isControlCenterFinancialMutationAction('POST', 'admin/kiorly-plans/proposals/kpp_1/approve')).toBe(true);
    expect(isControlCenterFinancialMutationAction('POST', 'admin/kiorly-plans/proposals/kpp_1/reject')).toBe(true);
    expect(isControlCenterFinancialMutationAction('POST', 'admin/kiorly-plans/proposals/kpp_1/withdraw')).toBe(false);
    expect(isControlCenterFinancialMutationAction('POST', 'admin/bookings')).toBe(false);
    expect(isControlCenterFinancialMutationAction('POST', 'admin/kiorly-plans')).toBe(false);
  });

  it('assertControlCenterCapability throws FEATURE_DISABLED for finer switches (R-13 call sites)', () => {
    const expectDenied = (capability: 'adminWrites' | 'elevation' | 'financialMutations', env: NodeJS.ProcessEnv) => {
      try {
        assertControlCenterCapability(capability, env);
        throw new Error(`expected ${capability} denial`);
      } catch (e) {
        expect(e).toBeInstanceOf(ApiError);
        const err = e as ApiError;
        expect(err.getStatus()).toBe(403);
        expect(err.getResponse()).toEqual(
          expect.objectContaining({ code: 'FEATURE_DISABLED', capability, scope: 'env' }),
        );
      }
    };
    expectDenied('adminWrites', { CONTROL_CENTER_ADMIN_WRITES_ENABLED: 'false' });
    expectDenied('elevation', { CONTROL_CENTER_ELEVATION_ENABLED: 'false' });
    expectDenied('financialMutations', { CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED: 'false' });
    // Simulate path is not a financial mutation classifier target.
    expect(isControlCenterFinancialMutationAction('POST', 'admin/internal/control-center/commercial-simulate')).toBe(false);
  });
});
