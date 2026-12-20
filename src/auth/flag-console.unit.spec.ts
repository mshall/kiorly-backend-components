import { describe, expect, it } from '@jest/globals';
import {
  BUSINESS_FLAG_PRODUCTS,
  flagConsoleOf,
  flagConsoleTable,
  flagOwner,
  ownsFlagProduct,
} from './internal-roles';

describe('flag console ownership (Control Center)', () => {
  it('assigns provider products to business and the rest to marketplace', () => {
    for (const p of BUSINESS_FLAG_PRODUCTS) expect(flagOwner(p)).toBe('business');
    expect(flagOwner('kiorly')).toBe('marketplace');
    expect(flagOwner('kiorly-account')).toBe('marketplace');
    expect(flagOwner('all')).toBe('marketplace');
  });

  it('gives platform_owner every console and product supers their own', () => {
    expect(flagConsoleOf(['platform_owner'])).toBe('all');
    expect(flagConsoleOf(['super_admin'])).toBe('all');
    expect(flagConsoleOf(['marketplace_super_admin'])).toBe('marketplace');
    expect(flagConsoleOf(['business_super_admin'])).toBe('business');
    expect(flagConsoleOf(['ops_admin'])).toBe('marketplace');
    expect(flagConsoleOf(['finance'])).toBeNull();
  });

  it('blocks cross-console product writes (FORBIDDEN_CONSOLE_SCOPE pattern)', () => {
    expect(ownsFlagProduct(['marketplace_super_admin'], 'kiorly')).toBe(true);
    expect(ownsFlagProduct(['marketplace_super_admin'], 'kiorly-clinic')).toBe(false);
    expect(ownsFlagProduct(['business_super_admin'], 'kiorly-lab')).toBe(true);
    expect(ownsFlagProduct(['business_super_admin'], 'kiorly')).toBe(false);
    expect(ownsFlagProduct(['platform_owner'], 'kiorly-clinic')).toBe(true);
    expect(ownsFlagProduct(['platform_owner'], 'kiorly')).toBe(true);
    expect(ownsFlagProduct(['ops_admin'], 'kiorly-pharmacy')).toBe(false);
  });

  it('renders a drift table for docs', () => {
    const table = flagConsoleTable(['kiorly', 'kiorly-clinic']);
    expect(table).toContain('kiorly');
    expect(table).toContain('kiorly-clinic');
    expect(table).toContain('marketplace_super_admin');
    expect(table).toContain('business_super_admin');
  });
});
