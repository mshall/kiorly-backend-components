import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAppleAppSiteAssociation, buildAssetLinks, FINGERPRINT_PLACEHOLDER, IOS_APP_LINK_PATHS, resolveAppLinksConfig, TEAM_ID_PLACEHOLDER } from './app-links';

const FP = Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');

const SNAPSHOT_DIR = join(__dirname, '../../test-fixtures/app-links/account-snapshot');
const TEMPLATES = ['apple-app-site-association.kiorly.json', 'assetlinks.kiorly.json'];
interface Mirror { domainsPatient: any; aasa: any; assetlinks: any }
const readJson = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const readMirror = (dir: string): Mirror => ({ domainsPatient: readJson(join(dir, 'domains.appLinks.patient.json')), aasa: readJson(join(dir, TEMPLATES[0]!)), assetlinks: readJson(join(dir, TEMPLATES[1]!)) });
const readSibling = (cfg: string): Mirror => ({ domainsPatient: readJson(join(cfg, 'domains.json')).appLinks.patient, aasa: readJson(join(cfg, 'app-links', TEMPLATES[0]!)), assetlinks: readJson(join(cfg, 'app-links', TEMPLATES[1]!)) });
function classifySibling(cfg: string): 'absent' | 'stale' | 'current' {
  if (!existsSync(join(cfg, 'domains.json'))) return 'absent';
  return TEMPLATES.every((t) => existsSync(join(cfg, 'app-links', t))) && readJson(join(cfg, 'domains.json')).appLinks?.patient?.iosPaths ? 'current' : 'stale';
}
/** Names of the published artefacts that no longer match what the builders emit. Empty = in sync. */
function mirrorMismatches(m: Mirror): string[] {
  const out: string[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(m.domainsPatient.iosPaths, [...IOS_APP_LINK_PATHS])) out.push('iosPaths');
  if (m.domainsPatient.iosBundleId !== 'com.kiorly.app') out.push('iosBundleId');
  if (!same(m.aasa.applinks, buildAppleAppSiteAssociation(resolveAppLinksConfig({})).applinks)) out.push('template-aasa');
  if (!same(m.assetlinks, buildAssetLinks(resolveAppLinksConfig({})))) out.push('assetlinks');
  return out;
}

describe('app link association files (GRW-P1-H)', () => {
  it('without config both files carry the NEEDS_HUMAN placeholders', () => {
    const r = resolveAppLinksConfig({});
    expect(r).toMatchObject({ teamPlaceholder: true, fingerprintPlaceholder: true });
    expect(buildAppleAppSiteAssociation(r).applinks.details[0]!.appIDs).toEqual([`${TEAM_ID_PLACEHOLDER}.com.kiorly.app`]);
    expect(buildAssetLinks(r)[0]!.target.sha256_cert_fingerprints).toEqual([FINGERPRINT_PLACEHOLDER]);
  });
  it('valid Team ID and fingerprints are used; malformed values fall back to the placeholder', () => {
    const ok = resolveAppLinksConfig({ appleTeamId: 'abcde12345', androidFingerprints: `${FP}, ${FP.toLowerCase()}` });
    expect(ok).toMatchObject({ teamId: 'ABCDE12345', teamPlaceholder: false, fingerprintPlaceholder: false });
    expect(ok.fingerprints).toEqual([FP, FP]);
    const bad = resolveAppLinksConfig({ appleTeamId: 'TEAM/../ID', androidFingerprints: 'AA:BB,not-a-fingerprint' });
    expect(bad).toMatchObject({ teamPlaceholder: true, fingerprintPlaceholder: true });
  });
  it('paths are a closed list: never the whole host, always a locale+market doctor or clinic path or a short link prefix', () => {
    const comps = buildAppleAppSiteAssociation(resolveAppLinksConfig({})).applinks.details[0]!.components.map((c) => c['/']);
    expect(comps).toEqual([...IOS_APP_LINK_PATHS]);
    expect(comps).not.toContain('/*');
    for (const p of comps) expect(p).toMatch(/^\/(ar\/\*\/(doctor|clinic|invite)\/\*|en\/\*\/(doctor|clinic|invite)\/\*|invite\/\*|r\/\*|q\/\*|appointment\/\*|a\/\*)$/);
  });
  it('builders match the committed snapshot of the kiorly-account config (hermetic, runs on every machine and in CI)', () => {
    expect(mirrorMismatches(readMirror(SNAPSHOT_DIR))).toEqual([]);
  });
  it('red-first: a drifted builder input or snapshot is reported, never passed silently', () => {
    const m = readMirror(SNAPSHOT_DIR);
    m.domainsPatient.iosPaths = [...m.domainsPatient.iosPaths, '/extra/*'];
    m.aasa.applinks.details[0].appIDs = ['X.com.other'];
    m.assetlinks[0].target.package_name = 'com.other';
    expect(mirrorMismatches(m).sort()).toEqual(['assetlinks', 'iosPaths', 'template-aasa']);
  });
  it('classifies a sibling checkout: absent, stale (actionable skip) or current', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'applinks-'));
    try {
      expect(classifySibling(join(tmp, 'nope'))).toBe('absent');
      const stale = join(tmp, 'stale');
      mkdirSync(join(stale, 'app-links'), { recursive: true });
      writeFileSync(join(stale, 'domains.json'), JSON.stringify({ appLinks: { patient: {} } }));
      writeFileSync(join(stale, 'app-links/apple-app-site-association.json'), '{}');
      expect(classifySibling(stale)).toBe('stale');
      const current = join(tmp, 'current');
      mkdirSync(join(current, 'app-links'), { recursive: true });
      const snap = readMirror(SNAPSHOT_DIR);
      writeFileSync(join(current, 'domains.json'), JSON.stringify({ appLinks: { patient: snap.domainsPatient } }));
      for (const f of ['apple-app-site-association.kiorly.json', 'assetlinks.kiorly.json']) copyFileSync(join(SNAPSHOT_DIR, f), join(current, 'app-links', f));
      expect(classifySibling(current)).toBe('current');
      expect(mirrorMismatches(readSibling(current))).toEqual([]);
      // present-but-different content is a real mismatch, not a skip
      writeFileSync(join(current, 'app-links/assetlinks.kiorly.json'), '[]');
      expect(classifySibling(current)).toBe('current');
      expect(mirrorMismatches(readSibling(current))).toEqual(['assetlinks']);
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  });
  it('also mirrors a sibling kiorly-account checkout when it is current; a stale sibling is an actionable skip, a current one that differs fails', () => {
    const dir = join(__dirname, '../../../../../kiorly-account/config');
    const kind = classifySibling(dir);
    if (kind === 'absent') return; // the committed snapshot above already guards this
    if (kind === 'stale') {
      console.warn(`[app-links] SKIPPED sibling check: ${dir} is a stale kiorly-account checkout (no *.kiorly.json templates). Run \`git -C ${dir}/.. pull\` to compare against it; the committed snapshot test still ran.`);
      return;
    }
    expect(mirrorMismatches(readSibling(dir))).toEqual([]);
  });
});
