/** Resolve env:/aws-sm style secret refs (G-XP-01 pattern; ops-local to avoid imaging cross-import). */
export function resolveSecretRef(ref: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const m = /^env:([A-Z][A-Z0-9_]{1,127})$/.exec(ref);
  const name = m ? m[1]! : ref.replace(/^(aws-sm|huawei-csms):/, '').split('#')[0]!.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const v = env[name];
  return v && v.length >= 16 ? v : null;
}
