import { describe, expect, it } from '@jest/globals';
import {
  adminSearchCategoriesForRoles,
  assertAdminSearchCategory,
  normalizeAdminSearchQuery,
} from './control-center-admin-search';

describe('control-center-admin-search', () => {
  it('platform owners get every category', () => {
    expect(adminSearchCategoriesForRoles(['platform_owner'])).toEqual([
      'reference', 'partners', 'staff', 'tickets', 'leads',
    ]);
  });

  it('support gets reference/partners/leads/tickets but not staff', () => {
    expect(adminSearchCategoriesForRoles(['support'])).toEqual([
      'reference', 'partners', 'tickets', 'leads',
    ]);
  });

  it('hr gets staff + reference only by default', () => {
    expect(adminSearchCategoriesForRoles(['hr'])).toEqual(['reference', 'staff']);
  });

  it('forbidden category throws', () => {
    expect(() => assertAdminSearchCategory(['hr'], 'leads')).toThrow(/FORBIDDEN_SEARCH_CATEGORY/);
    expect(assertAdminSearchCategory(['support'], 'tickets')).toBe('tickets');
    expect(assertAdminSearchCategory(['support'], undefined)).toBe('all');
  });

  it('refuses phone-shaped and too-short queries', () => {
    expect(normalizeAdminSearchQuery('a').ok).toBe(false);
    expect(normalizeAdminSearchQuery('+201012345678').ok).toBe(false);
    expect(normalizeAdminSearchQuery('01234567890').ok).toBe(false);
    expect(normalizeAdminSearchQuery('pc_abc').ok).toBe(true);
  });
});
