import { Inject, Injectable, Logger } from '@nestjs/common';
import { badRequest, conflict, forbidden, notFound } from '../../common/errors';
import { newId } from '../../common/ids';
import { VERSIONED_CONFIG, type ConfigActor, type VersionedConfigPort } from '../../common/ports/versioned-config.port';
import { PrismaService } from '../../prisma/prisma.service';
import { ZoneReads } from '../../prisma/zone-reads';
import { availableMethods, transitionErrors, validateControlPlane } from './control-plane';
import { simulate } from './routing';
import { EMPTY_CONTROL_PLANE, type PayControlPlaneDoc, type PaymentContext } from './types';

export const PAY_CONTROL_PLANE_KIND = 'PAY_CONTROL_PLANE';
export interface InForce { doc: PayControlPlaneDoc; version: number; versionId: string | null; source: 'ACTIVE' | 'PROPOSED_DEFAULT' | 'LAST_KNOWN_GOOD' }

/**
 * Kiorly Pay payment control plane (mandate section 12) on the EXISTING versioned maker-checker engine (GrowthConfigService, kind PAY_CONTROL_PLANE, GLOBAL scope):
 * draft -> submit -> a different super admin approves -> ACTIVE at its effective date; diff, history, rollback as a new version and the propagation monitor come from that engine.
 * This service adds what is payment-specific:
 *  - typed validation of the document AND of the transition from the document in force (lifecycle moves, nothing referenced is removed, retirement only without open obligations);
 *  - dry run: validation, transition check, lifecycle diff and a routing simulation of real recent contexts under both documents (nothing sent, nothing stored);
 *  - last-known-good: a stored document that no longer validates at runtime is never half-applied; the last good one keeps serving and the event is audited;
 *  - emergency kill switches: ON by one ops person (it only stops new payments), OFF only by a second person.
 */
@Injectable()
export class PayControlPlaneService {
  private readonly log = new Logger('pay-control-plane');
  private lastKnownGood: InForce | null = null;
  constructor(private readonly prisma: PrismaService, @Inject(VERSIONED_CONFIG) private readonly config: VersionedConfigPort, private readonly zoneReads: ZoneReads) {}

  async inForce(at?: Date): Promise<InForce> {
    const r = await this.config.resolve<PayControlPlaneDoc>(PAY_CONTROL_PLANE_KIND, at ? { at } : {});
    const errors = validateControlPlane(r.payload);
    if (!errors.length) {
      const v: InForce = { doc: r.payload, version: r.version, versionId: r.versionId, source: r.source };
      if (!at) this.lastKnownGood = v;
      return v;
    }
    this.log.error(`PAY_CONTROL_PLANE version ${r.version} failed runtime validation (${errors.length} errors); serving last-known-good ${this.lastKnownGood?.version ?? 'empty'}`);
    await this.prisma.auditLog.create({ data: { actor: 'system', action: 'pay.control_plane_invalid', resource: 'GrowthConfigVersion', resourceId: r.versionId, metadata: { version: r.version, errors: errors.slice(0, 20) } } }).catch(() => undefined);
    return this.lastKnownGood ? { ...this.lastKnownGood, source: 'LAST_KNOWN_GOOD' } : { doc: EMPTY_CONTROL_PLANE, version: 0, versionId: null, source: 'LAST_KNOWN_GOOD' };
  }

  /** Accounts ever used by an attempt (they can never be removed from the document, only retired). */
  private async usedAccounts(): Promise<Set<string>> {
    const rows = await this.prisma.paymentAttempt.findMany({ distinct: ['providerAccountId'], select: { providerAccountId: true } });
    return new Set(rows.map((r) => r.providerAccountId));
  }

  /** What still ties a provider account to money: a retirement is refused while any of these is non-zero (mandate section 16). */
  async retirementBlockers(accountId: string) {
    const [unknownAttempts, pendingAttempts, openRefunds, openDisputes, unsettledPayouts, authorised] = await Promise.all([
      this.prisma.paymentAttempt.count({ where: { providerAccountId: accountId, state: 'UNKNOWN' } }),
      this.prisma.paymentAttempt.count({ where: { providerAccountId: accountId, state: { in: ['STARTED', 'PENDING'] } } }),
      this.prisma.refund.count({ where: { status: 'REQUESTED', payment: { providerAccountId: accountId } } }),
      this.prisma.paymentDispute.count({ where: { state: 'OPEN', payment: { providerAccountId: accountId } } }),
      this.prisma.payout.count({ where: { providerAccountId: accountId, status: { in: ['REQUESTED', 'APPROVED', 'SUBMITTED', 'PROCESSING'] } } }),
      this.prisma.paymentIntent.count({ where: { providerAccountId: accountId, status: { in: ['AUTHORIZED', 'PROCESSING', 'UNKNOWN'] } } }),
    ]);
    const b = { unknownAttempts, pendingAttempts, openRefunds, openDisputes, unsettledPayouts, authorisedNotCaptured: authorised };
    return { blockers: b, clear: Object.values(b).every((n) => n === 0) };
  }

  /** Every check a proposal must pass, without writing anything. */
  async check(next: PayControlPlaneDoc): Promise<{ errors: string[]; current: InForce }> {
    const current = await this.inForce();
    const errors = [...validateControlPlane(next)];
    if (errors.length) return { errors, current }; // a malformed document is refused as a whole (400), before anything reads its collections
    errors.push(...transitionErrors(current.doc, next, await this.usedAccounts()));
    for (const a of next.providerAccounts) {
      const before = current.doc.providerAccounts.find((x) => x.id === a.id);
      if (a.lifecycle === 'RETIRED' && before && before.lifecycle !== 'RETIRED') {
        const r = await this.retirementBlockers(a.id);
        if (!r.clear) errors.push(`provider account ${a.id} cannot be retired yet: ${Object.entries(r.blockers).filter(([, n]) => n > 0).map(([k, n]) => `${k}=${n}`).join(', ')}`);
      }
    }
    return { errors, current };
  }

  /** Dry run with impact analysis. `contexts` default to the last 200 orchestrated payments (their country, currency, method, product, amount and merchant only). */
  async dryRun(next: PayControlPlaneDoc, contexts?: PaymentContext[]) {
    const { errors, current } = await this.check(next);
    if (errors.length) return { valid: false, errors, currentVersion: current.version, lifecycle: [], simulated: 0, changed: 0, newlyRejected: 0, samples: [] };
    const lifecycle = next.providerAccounts.map((a) => ({ id: a.id, from: current.doc.providerAccounts.find((x) => x.id === a.id)?.lifecycle ?? null, to: a.lifecycle })).filter((x) => x.from !== x.to);
    const ctx = contexts ?? (await this.prisma.paymentIntent.findMany({ where: { product: { not: null } }, orderBy: { createdAt: 'desc' }, take: 200 })).map((p) => ({ product: p.product!, tenantRef: p.clinicId, merchantId: p.merchantId ?? undefined, country: countryOf(current.doc, p.currency), currency: p.currency, amountMinor: p.amountMinor, method: (p.method ?? 'card') as PaymentContext['method'], environment: envOf(current.doc, p.providerAccountId), bucketKey: p.id }));
    const suspended = await this.suspendedTargets();
    const sim = errors.length ? [] : simulate(current.doc, next, ctx, { suspended });
    return { valid: errors.length === 0, errors, currentVersion: current.version, lifecycle, simulated: sim.length, changed: sim.filter((s) => s.changed).length, newlyRejected: sim.filter((s) => s.proposedRejection && s.current).length, samples: sim.filter((s) => s.changed).slice(0, 50) };
  }

  /** Maker side: validates, then creates and submits a draft on the shared engine. The checker approves through the existing growth-config approval endpoint. */
  async propose(actor: ConfigActor, next: PayControlPlaneDoc, o: { reason: string; effectiveFrom?: Date | null; ticket?: string }) {
    if (!o.reason || o.reason.trim().length < 10) throw badRequest('REASON_REQUIRED', 'A change to the payment control plane needs a reason (10+ characters)');
    const { errors } = await this.check(next);
    if (errors.length) throw badRequest('PAY_CONTROL_PLANE_INVALID', 'The proposed payment configuration is refused', { errors });
    const draft = await this.config.createDraft(actor, { kind: PAY_CONTROL_PLANE_KIND, scope: 'GLOBAL', scopeId: '', payload: next as unknown as Record<string, unknown>, effectiveFrom: o.effectiveFrom ?? null, reason: o.reason, ticket: o.ticket });
    return this.config.submit(actor, draft.id);
  }

  /** Approval re-checks the transition against what is in force NOW (another version may have been activated since the proposal). */
  async approve(actor: ConfigActor, versionId: string) {
    const row = await this.zoneReads.of('GrowthConfigVersion').findUnique({ where: { id: versionId } });
    if (!row || row.kind !== PAY_CONTROL_PLANE_KIND) throw notFound('CONFIG_VERSION_NOT_FOUND', 'Unknown payment configuration version');
    const { errors } = await this.check(row.payload as unknown as PayControlPlaneDoc);
    if (errors.length) throw conflict('PAY_CONTROL_PLANE_STALE', 'The proposal no longer applies to the configuration in force', { errors });
    return this.config.approve(actor, versionId);
  }

  async methods(ctx: Omit<PaymentContext, 'method'>, merchantAccountIds: Set<string> | null) {
    const { doc } = await this.inForce();
    return availableMethods(doc, ctx, { suspended: await this.suspendedTargets(), merchantAccountIds });
  }

  // ───────────── kill switches ─────────────
  async suspendedTargets(): Promise<Set<string>> {
    const rows = await this.prisma.payKillSwitch.findMany({ where: { liftedAt: null }, select: { target: true } });
    return new Set(rows.map((r) => r.target));
  }
  async killSwitchOn(actor: string, target: string, reason: string) {
    if (!/^(provider:)?[a-z0-9][a-z0-9_.:-]{1,79}$/.test(target)) throw badRequest('INVALID_TARGET', 'target is a provider account id or provider:<id>');
    if (!reason || reason.trim().length < 10) throw badRequest('REASON_REQUIRED', 'An emergency stop needs a reason (10+ characters)');
    const open = await this.prisma.payKillSwitch.findFirst({ where: { target, liftedAt: null } });
    if (open) return open;
    const row = await this.prisma.payKillSwitch.create({ data: { id: newId('pks'), target, reason: reason.slice(0, 300), activatedBy: actor } });
    await this.prisma.auditLog.create({ data: { actor, action: 'pay.kill_switch_on', resource: 'PayKillSwitch', resourceId: row.id, metadata: { target, reason: row.reason } } });
    return row;
  }
  async killSwitchRequestLift(actor: string, id: string) {
    const r = await this.prisma.payKillSwitch.updateMany({ where: { id, liftedAt: null, liftRequestedBy: null }, data: { liftRequestedBy: actor, liftRequestedAt: new Date() } });
    if (!r.count) throw conflict('NOT_LIFTABLE', 'Unknown, already lifted, or a lift is already requested');
    await this.prisma.auditLog.create({ data: { actor, action: 'pay.kill_switch_lift_requested', resource: 'PayKillSwitch', resourceId: id, metadata: {} } });
    return this.prisma.payKillSwitch.findUniqueOrThrow({ where: { id } });
  }
  async killSwitchLift(actor: string, id: string) {
    const row = await this.prisma.payKillSwitch.findUnique({ where: { id } });
    if (!row || row.liftedAt) throw conflict('NOT_LIFTABLE', 'Unknown or already lifted');
    if (!row.liftRequestedBy) throw conflict('LIFT_NOT_REQUESTED', 'A second person lifts a stop only after a lift was requested');
    if (row.liftRequestedBy === actor) throw forbidden('SAME_PERSON', 'The person who requested the lift cannot also approve it');
    await this.prisma.payKillSwitch.update({ where: { id }, data: { liftedBy: actor, liftedAt: new Date() } });
    await this.prisma.auditLog.create({ data: { actor, action: 'pay.kill_switch_lifted', resource: 'PayKillSwitch', resourceId: id, metadata: { target: row.target, requestedBy: row.liftRequestedBy } } });
    return this.prisma.payKillSwitch.findUniqueOrThrow({ where: { id } });
  }
}

const countryOf = (doc: PayControlPlaneDoc, currency: string) => doc.countryProfiles.find((c) => c.defaultCurrency === currency)?.country ?? 'EG';
const envOf = (doc: PayControlPlaneDoc, accountId: string | null) => doc.providerAccounts.find((a) => a.id === accountId)?.environment ?? 'SIMULATED';
