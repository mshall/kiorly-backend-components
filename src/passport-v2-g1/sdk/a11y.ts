/**
 * Accessibility primitives shared by web and mobile (React Native). Pure data: they return attribute sets, so any renderer applies them.
 * They encode rules (labelled controls, live regions for pending/denied/error, focus return, 44 px targets, RTL-safe direction), not visuals.
 */
export type Dir = 'rtl' | 'ltr';
export const dirFor = (locale: string): Dir => (locale === 'ar' ? 'rtl' : 'ltr');
export const MIN_TARGET_PX = 44;
export type Surface = 'web' | 'mobile';

export interface A11yProps { web: Record<string, string | number | boolean>; mobile: Record<string, string | number | boolean | Record<string, boolean>> }
export function labelledControl(label: string, o: { described?: string; disabledReason?: string } = {}): A11yProps {
  if (!label.trim()) throw new Error('A control needs a visible text label');
  return {
    web: { 'aria-label': label, ...(o.described ? { 'aria-describedby': o.described } : {}), ...(o.disabledReason ? { 'aria-disabled': true, title: o.disabledReason } : {}) },
    mobile: { accessibilityLabel: label, accessibilityRole: 'button', ...(o.disabledReason ? { accessibilityState: { disabled: true }, accessibilityHint: o.disabledReason } : {}) },
  };
}
export type StateKind = 'pending' | 'denied' | 'empty' | 'error' | 'recovered' | 'success';
/** Status regions: errors and denials interrupt (assertive), the rest are polite. */
export function statusRegion(kind: StateKind, message: string): A11yProps {
  const assertive = kind === 'error' || kind === 'denied';
  return {
    web: { role: assertive ? 'alert' : 'status', 'aria-live': assertive ? 'assertive' : 'polite', 'aria-atomic': true, 'data-state': kind, 'aria-label': message },
    mobile: { accessibilityLiveRegion: assertive ? 'assertive' : 'polite', accessibilityRole: assertive ? 'alert' : 'text', accessibilityLabel: message },
  };
}
export const targetSize = (widthPx: number, heightPx: number): { ok: boolean; needed: number } => ({ ok: widthPx >= MIN_TARGET_PX && heightPx >= MIN_TARGET_PX, needed: MIN_TARGET_PX });
/** QR scanning must have a non-camera route: manual code entry with the same server checks. */
export const qrScanFallback = (locale: string): { manualEntry: true; dir: Dir; keyboardShortcut: string } => ({ manualEntry: true, dir: dirFor(locale), keyboardShortcut: 'Enter' });
/** Shared-device safety: sign-out clears drafts and returns focus to a neutral element. */
export const sharedDeviceSignOut = (): { clear: string[]; focusTarget: 'sign-in'; announce: true } => ({ clear: ['drafts', 'subjectContext', 'searchHistory', 'pushTokens', 'deepLinkState'], focusTarget: 'sign-in', announce: true });
