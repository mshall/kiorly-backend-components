/**
 * ENT-08 approval governance: the governed-action catalogue and its pure rules (no I/O).
 *
 * One maker-checker engine for every enterprise-ops mutation that changes access, status or configuration:
 * the requester files an action, distinct eligible approvers sign the content hash, and the final approval applies
 * the action through the owning domain API (never a parallel write path). Configuration classes with no runtime
 * writer (IdP configuration, deploy-time switches) end HANDED_OFF: approved, recorded, applied by their owner.
 */
import { createHash } from 'node:crypto';
import { canAccessWorkspace, isPlatformOwner, type ProductScope } from '../auth/auth-public';
import type { EnterpriseDomain } from './enterprise-ops-flags';

export const RISK_LEVELS = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const ACTION_STATUSES = ['PENDING_APPROVAL', 'APPLIED', 'REJECTED', 'WITHDRAWN', 'FAILED', 'EXPIRED', 'HANDED_OFF'] as const;
export type ActionStatus = (typeof ACTION_STATUSES)[number];
export const OPEN_ACTION_STATUSES: readonly ActionStatus[] = ['PENDING_APPROVAL', 'FAILED'];

export type EmergencyCapabilityRef = 'adminWrites' | 'elevation';

export interface GovernedActionDef {
  type: string;
  domain: EnterpriseDomain;
  risk: RiskLevel;
  requiredApprovals: number;
  /** Approvals (and the apply they trigger) need a fresh MFA step-up. */
  stepUp: boolean;
  targetTypes: readonly string[];
  /** Who may file the request (Control Center supers always may within their workspace). */
  requesterRoles: readonly string[];
  /** Who may approve / reject (never the requester, never the subject of the change). */
  approverRoles: readonly string[];
  ttlHours: number;
  /** Emergency switch the apply step honours (finer CC switches). */
  capability: EmergencyCapabilityRef;
  /** Applied by the owning domain outside this process (recorded, never executed here). */
  handOff?: true;
  labelEn: string;
  labelAr: string;
}

const PO = ['platform_owner', 'super_admin'];
const SUPERS = [...PO, 'marketplace_super_admin', 'business_super_admin'];
const STEWARDS = ['identity_provider_steward', 'identity_org_steward', 'identity_workforce_steward'];
const MP_SUPPORT = ['support', 'ops_admin', ...PO, 'marketplace_super_admin'];

const d = (x: GovernedActionDef): GovernedActionDef => x;

export const GOVERNED_ACTIONS: readonly GovernedActionDef[] = [
  // CLOSE-028 registry lifecycle (applied through OrganizationRegistryService.setStatus)
  d({ type: 'registry.verify', domain: 'registry', risk: 'LOW', requiredApprovals: 1, stepUp: true, targetTypes: ['ORGANIZATION', 'FACILITY', 'BRANCH', 'PRACTITIONER', 'WORKFORCE'], requesterRoles: [...SUPERS, ...STEWARDS, 'ops_admin'], approverRoles: [...PO, ...STEWARDS], ttlHours: 72, capability: 'adminWrites', labelEn: 'Verify registry record', labelAr: 'توثيق سجل في السجل' }),
  d({ type: 'registry.suspend', domain: 'registry', risk: 'MEDIUM', requiredApprovals: 1, stepUp: true, targetTypes: ['ORGANIZATION', 'FACILITY', 'BRANCH', 'PRACTITIONER', 'WORKFORCE'], requesterRoles: [...SUPERS, ...STEWARDS, 'ops_admin'], approverRoles: [...PO, ...STEWARDS], ttlHours: 48, capability: 'adminWrites', labelEn: 'Suspend registry record', labelAr: 'إيقاف سجل مؤقتًا' }),
  d({ type: 'registry.reinstate', domain: 'registry', risk: 'MEDIUM', requiredApprovals: 1, stepUp: true, targetTypes: ['ORGANIZATION', 'FACILITY', 'BRANCH', 'PRACTITIONER', 'WORKFORCE'], requesterRoles: [...SUPERS, ...STEWARDS, 'ops_admin'], approverRoles: [...PO, ...STEWARDS], ttlHours: 72, capability: 'adminWrites', labelEn: 'Reinstate registry record', labelAr: 'إعادة تفعيل سجل' }),
  d({ type: 'registry.close', domain: 'registry', risk: 'HIGH', requiredApprovals: 2, stepUp: true, targetTypes: ['ORGANIZATION', 'BRANCH', 'WORKFORCE'], requesterRoles: [...SUPERS, ...STEWARDS], approverRoles: [...PO, ...STEWARDS], ttlHours: 72, capability: 'adminWrites', labelEn: 'Close registry record', labelAr: 'إغلاق سجل نهائيًا' }),
  // CLOSE-029 patient account administration (Marketplace; masked; applied through Auth sessions + Reliability case APIs)
  d({ type: 'patient.revoke_sessions', domain: 'patientActions', risk: 'MEDIUM', requiredApprovals: 1, stepUp: true, targetTypes: ['PATIENT_ACCOUNT'], requesterRoles: MP_SUPPORT, approverRoles: ['ops_admin', ...PO, 'marketplace_super_admin'], ttlHours: 24, capability: 'adminWrites', labelEn: 'Sign the account out everywhere', labelAr: 'تسجيل خروج الحساب من كل الأجهزة' }),
  d({ type: 'patient.warn', domain: 'patientActions', risk: 'MEDIUM', requiredApprovals: 1, stepUp: true, targetTypes: ['PATIENT_ACCOUNT'], requesterRoles: MP_SUPPORT, approverRoles: ['ops_admin', ...PO, 'marketplace_super_admin'], ttlHours: 48, capability: 'adminWrites', labelEn: 'Warn the account (conduct case)', labelAr: 'إنذار الحساب (حالة سلوك)' }),
  d({ type: 'patient.suspend', domain: 'patientActions', risk: 'HIGH', requiredApprovals: 1, stepUp: true, targetTypes: ['PATIENT_ACCOUNT'], requesterRoles: MP_SUPPORT, approverRoles: ['ops_admin', ...PO, 'marketplace_super_admin'], ttlHours: 48, capability: 'adminWrites', labelEn: 'Suspend the account (conduct case)', labelAr: 'إيقاف الحساب (حالة سلوك)' }),
  d({ type: 'patient.lift_sanction', domain: 'patientActions', risk: 'MEDIUM', requiredApprovals: 1, stepUp: true, targetTypes: ['PATIENT_ACCOUNT'], requesterRoles: MP_SUPPORT, approverRoles: ['ops_admin', ...PO, 'marketplace_super_admin'], ttlHours: 48, capability: 'adminWrites', labelEn: 'Restore the account (lift sanction)', labelAr: 'استعادة الحساب (رفع الإجراء)' }),
  // CLOSE-031 Trust & Safety enforcement (applied through PartnerOnboardingService pause / resume)
  d({ type: 'trust_safety.pause_partner', domain: 'trustSafety', risk: 'HIGH', requiredApprovals: 1, stepUp: true, targetTypes: ['PARTNER_ORG'], requesterRoles: [...SUPERS, 'ops_admin', 'kiorly_admin', 'kiorly_ops'], approverRoles: [...SUPERS, 'ops_admin', 'kiorly_admin'], ttlHours: 24, capability: 'adminWrites', labelEn: 'Pause partner connection', labelAr: 'إيقاف ربط الشريك مؤقتًا' }),
  d({ type: 'trust_safety.resume_partner', domain: 'trustSafety', risk: 'MEDIUM', requiredApprovals: 1, stepUp: true, targetTypes: ['PARTNER_ORG'], requesterRoles: [...SUPERS, 'ops_admin', 'kiorly_admin', 'kiorly_ops'], approverRoles: [...SUPERS, 'ops_admin', 'kiorly_admin'], ttlHours: 72, capability: 'adminWrites', labelEn: 'Resume partner connection', labelAr: 'استئناف ربط الشريك' }),
  // CLOSE-035 custom roles + delegation (privilege-changing → elevation switch)
  d({ type: 'roles.custom_role_activate', domain: 'accessGovernance', risk: 'HIGH', requiredApprovals: 2, stepUp: true, targetTypes: ['CUSTOM_ROLE'], requesterRoles: [...SUPERS, 'hr', 'kiorly_hr'], approverRoles: PO, ttlHours: 72, capability: 'elevation', labelEn: 'Activate custom role', labelAr: 'تفعيل دور مخصص' }),
  d({ type: 'roles.delegation_grant', domain: 'accessGovernance', risk: 'HIGH', requiredApprovals: 1, stepUp: true, targetTypes: ['DELEGATION'], requesterRoles: [...SUPERS, 'ops_admin', 'finance', 'support', 'growth_admin', 'hr', 'legal', 'kiorly_admin', 'kiorly_hr', 'kiorly_legal', 'kiorly_finance'], approverRoles: [...SUPERS, 'hr', 'kiorly_hr'], ttlHours: 48, capability: 'elevation', labelEn: 'Grant delegation', labelAr: 'منح تفويض' }),
  // CLOSE-036 configuration governance (no runtime writer here → HANDED_OFF to the owning workflow)
  d({ type: 'config.change', domain: 'configGovernance', risk: 'MEDIUM', requiredApprovals: 1, stepUp: true, targetTypes: ['CONFIG_KEY'], requesterRoles: [...SUPERS, 'ops_admin', 'identity_provider_steward'], approverRoles: [...SUPERS, 'identity_provider_steward'], ttlHours: 72, capability: 'adminWrites', handOff: true, labelEn: 'Configuration change', labelAr: 'تغيير إعدادات' }),
];

const BY_TYPE = new Map(GOVERNED_ACTIONS.map((a) => [a.type, a]));
export const governedActionDef = (type: string): GovernedActionDef | undefined => BY_TYPE.get(type);

/** Role match inside the workspace gate (product supers only ever pass it for their own product). */
export function rolesMayAct(roles: readonly string[], allowed: readonly string[], workspace: ProductScope, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!canAccessWorkspace(roles, workspace, env)) return false;
  return isPlatformOwner(roles) || allowed.some((r) => roles.includes(r));
}

export type Approval = { sub: string; at: string; note?: string | null };

export interface ActionRow {
  id: string;
  actionType: string;
  status: string;
  productScope: string;
  targetType: string;
  targetRef: string;
  payload: unknown;
  requestedBy: string;
  requiredApprovals: number;
  approvals: unknown;
  contentHash: string;
  expiresAt: Date;
}

/** Canonical JSON (sorted keys) so a hash never depends on key order. */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}

export function actionContentHash(a: { actionType: string; targetType: string; targetRef: string; payload: unknown; productScope: string; market: string }): string {
  return createHash('sha256').update(canonicalJson(a)).digest('hex');
}

export const approvalsOf = (row: Pick<ActionRow, 'approvals'>): Approval[] =>
  Array.isArray(row.approvals) ? (row.approvals as Approval[]).filter((x) => x && typeof x.sub === 'string') : [];

export type Denial = { ok: false; code: string; message: string; status: 400 | 403 | 409 };
export type Verdict<T = undefined> = ({ ok: true } & (T extends undefined ? object : { value: T })) | Denial;
const deny = (status: Denial['status'], code: string, message: string): Denial => ({ ok: false, code, message, status });

export interface RequestInput {
  actionType: string;
  targetType: string;
  targetRef: string;
  productScope: ProductScope;
  reason: string;
}

/** Can this principal file the request at all (type known, target type allowed, role + workspace, reason). */
export function decideRequest(roles: readonly string[], i: RequestInput, env: NodeJS.ProcessEnv = process.env): Verdict<GovernedActionDef> {
  const def = governedActionDef(i.actionType);
  if (!def) return deny(400, 'ACTION_UNKNOWN', `Unknown governed action ${i.actionType}`);
  if (!def.targetTypes.includes(i.targetType)) return deny(400, 'TARGET_TYPE_INVALID', `${i.actionType} applies to ${def.targetTypes.join(', ')}`);
  if (!i.targetRef?.trim()) return deny(400, 'TARGET_REQUIRED', 'A target reference is required');
  if (!i.reason || i.reason.trim().length < 10) return deny(400, 'REASON_REQUIRED', 'Give a reason of at least 10 characters');
  if (!rolesMayAct(roles, [...def.requesterRoles, ...SUPERS], i.productScope, env)) return deny(403, 'FORBIDDEN_ROLE', 'Your seat cannot request this action in this workspace');
  return { ok: true, value: def };
}

export interface ApproveContext {
  now: Date;
  /** Subs that may never approve this action (e.g. the delegate or the delegator of a delegation). */
  conflictedSubs?: readonly string[];
}

/** Approve one pending action. Returns whether this approval completes the quorum. */
export function decideApprove(
  actor: { sub: string; roles: readonly string[] },
  row: ActionRow,
  ctx: ApproveContext,
  env: NodeJS.ProcessEnv = process.env,
): Verdict<{ complete: boolean; approvals: Approval[] }> {
  const def = governedActionDef(row.actionType);
  if (!def) return deny(409, 'ACTION_UNKNOWN', 'This action type is no longer in the catalogue');
  if (row.status !== 'PENDING_APPROVAL') return deny(409, 'ACTION_NOT_PENDING', `The action is ${row.status}`);
  if (row.expiresAt.getTime() <= ctx.now.getTime()) return deny(409, 'ACTION_EXPIRED', 'The approval window has passed; file a new request');
  if (actor.sub === row.requestedBy) return deny(403, 'MAKER_CHECKER_SAME_PRINCIPAL', 'The requester cannot approve their own request');
  if (ctx.conflictedSubs?.includes(actor.sub)) return deny(403, 'APPROVER_CONFLICTED', 'The subject of the change cannot approve it');
  const approvals = approvalsOf(row);
  if (approvals.some((a) => a.sub === actor.sub)) return deny(409, 'ALREADY_APPROVED', 'You already approved this action; a different approver is needed');
  if (!rolesMayAct(actor.roles, def.approverRoles, row.productScope as ProductScope, env)) return deny(403, 'FORBIDDEN_APPROVER', 'Your seat cannot approve this action in this workspace');
  const next = [...approvals, { sub: actor.sub, at: ctx.now.toISOString() }];
  return { ok: true, value: { complete: next.length >= Math.max(1, row.requiredApprovals), approvals: next } };
}

export function decideReject(actor: { sub: string; roles: readonly string[] }, row: ActionRow, env: NodeJS.ProcessEnv = process.env): Verdict {
  const def = governedActionDef(row.actionType);
  if (!def) return deny(409, 'ACTION_UNKNOWN', 'This action type is no longer in the catalogue');
  if (row.status !== 'PENDING_APPROVAL' && row.status !== 'FAILED') return deny(409, 'ACTION_NOT_OPEN', `The action is ${row.status}`);
  if (actor.sub === row.requestedBy) return deny(403, 'MAKER_CHECKER_SAME_PRINCIPAL', 'Withdraw your own request instead of rejecting it');
  if (!rolesMayAct(actor.roles, def.approverRoles, row.productScope as ProductScope, env)) return deny(403, 'FORBIDDEN_APPROVER', 'Your seat cannot decide this action');
  return { ok: true };
}

export function decideWithdraw(actor: { sub: string }, row: ActionRow): Verdict {
  if (row.status !== 'PENDING_APPROVAL' && row.status !== 'FAILED') return deny(409, 'ACTION_NOT_OPEN', `The action is ${row.status}`);
  if (actor.sub !== row.requestedBy) return deny(403, 'NOT_REQUESTER', 'Only the requester can withdraw');
  return { ok: true };
}

/** A FAILED apply may be retried by an approver who already signed (content unchanged — the hash is re-checked). */
export function decideRetry(actor: { sub: string; roles: readonly string[] }, row: ActionRow, env: NodeJS.ProcessEnv = process.env): Verdict {
  const def = governedActionDef(row.actionType);
  if (!def) return deny(409, 'ACTION_UNKNOWN', 'This action type is no longer in the catalogue');
  if (row.status !== 'FAILED') return deny(409, 'ACTION_NOT_FAILED', 'Only a failed apply can be retried');
  if (!approvalsOf(row).some((a) => a.sub === actor.sub)) return deny(403, 'NOT_AN_APPROVER', 'Only an approver of this action can retry it');
  if (!rolesMayAct(actor.roles, def.approverRoles, row.productScope as ProductScope, env)) return deny(403, 'FORBIDDEN_APPROVER', 'Your seat cannot apply this action');
  return { ok: true };
}

/** The reviewed content must not have changed between request and apply. */
export function contentIntact(row: ActionRow & { market: string }): boolean {
  return actionContentHash({ actionType: row.actionType, targetType: row.targetType, targetRef: row.targetRef, payload: row.payload, productScope: row.productScope, market: row.market }) === row.contentHash;
}

export function expiresAtFor(def: GovernedActionDef, now: Date): Date {
  return new Date(now.getTime() + def.ttlHours * 3_600_000);
}

/** Who may see an action in the list: requester, eligible approvers, platform owners — always inside the action's workspace. */
export function mayViewAction(actor: { sub: string; roles: readonly string[] }, row: Pick<ActionRow, 'actionType' | 'productScope' | 'requestedBy'>, env: NodeJS.ProcessEnv = process.env): boolean {
  if (actor.sub === row.requestedBy) return true;
  const def = governedActionDef(row.actionType);
  if (!def) return isPlatformOwner(actor.roles);
  return rolesMayAct(actor.roles, [...def.approverRoles, ...def.requesterRoles], row.productScope as ProductScope, env);
}
