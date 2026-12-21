/**
 * R10-20 — Automated provider follow-up workflows (pure rules).
 *
 * Deterministic triggers via CS / workflow / messaging / scheduler seams.
 * Starts with internal tasks + approved notifications only.
 * NO live external messaging, NO auto discounts/suspend/financial mutations without authorization.
 */

export const PROVIDER_FOLLOWUP_ENABLE_ENV = 'CONTROL_CENTER_PROVIDER_FOLLOWUP_AUTOMATION_ENABLED';

/** OFF by default (ADR-023). */
export function providerFollowupAutomationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[PROVIDER_FOLLOWUP_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function providerFollowupAutomationDenial(env: NodeJS.ProcessEnv = process.env): {
  code: 'FEATURE_DISABLED';
  key: string;
  scope: 'env';
  message: string;
} | null {
  if (providerFollowupAutomationEnabled(env)) return null;
  return {
    code: 'FEATURE_DISABLED',
    key: PROVIDER_FOLLOWUP_ENABLE_ENV,
    scope: 'env',
    message: `Provider follow-up automation is off (set ${PROVIDER_FOLLOWUP_ENABLE_ENV}=true to enable)`,
  };
}

const BREAK_GLASS = ['platform_owner', 'super_admin'] as const;

export const FOLLOWUP_READ_ROLES: readonly string[] = [
  ...BREAK_GLASS,
  'business_super_admin',
  'kiorly_admin',
  'kiorly_ops',
  'kiorly_sales',
  'kiorly_support',
];
export const FOLLOWUP_WRITE_ROLES: readonly string[] = [
  ...BREAK_GLASS,
  'business_super_admin',
  'kiorly_admin',
  'kiorly_ops',
];
export const FOLLOWUP_APPROVE_ROLES: readonly string[] = [
  ...BREAK_GLASS,
  'business_super_admin',
  'kiorly_admin',
];

export const FOLLOWUP_TRIGGERS = [
  'REGISTRATION_INCOMPLETE',
  'ONBOARDING_INCOMPLETE',
  'NEW_PROVIDER',
  'TRIAL_NEARING',
  'TRIAL_EXPIRED',
  'NO_FIRST_USAGE',
  'PAYING_INACTIVE',
  'RENEWAL_UPCOMING',
  'FAILED_PAYMENT',
  'DEMO_NO_SHOW',
  'PROSPECT_STALE',
  'MIGRATION_BLOCKED',
  'CREDENTIAL_EXPIRING',
  'SUPPORT_SLA_BREACH',
  'CUSTOMER_REACTIVATED',
] as const;
export type FollowupTriggerKind = (typeof FOLLOWUP_TRIGGERS)[number];

export const FOLLOWUP_ACTIONS = ['INTERNAL_TASK', 'APPROVED_NOTIFICATION'] as const;
export type FollowupActionKind = (typeof FOLLOWUP_ACTIONS)[number];

/** Hard-blocked action kinds — require explicit founder authorization to ever enable. */
export const FORBIDDEN_FOLLOWUP_ACTIONS = [
  'AUTO_DISCOUNT',
  'AUTO_SUSPEND',
  'FINANCIAL_MUTATION',
  'LIVE_EXTERNAL_MESSAGE',
] as const;

export interface FollowupRuleDraft {
  key: string;
  triggerKind: FollowupTriggerKind;
  title: string;
  enabled?: boolean;
  paused?: boolean;
  scope?: Record<string, unknown>;
  conditions?: Record<string, unknown>;
  cooldownHours?: number;
  dedupeKeyTemplate?: string;
  requiresApproval?: boolean;
  actionKind?: FollowupActionKind;
  allowFinancialMutation?: boolean;
  allowExternalMessaging?: boolean;
}

export function planFollowupRule(input: FollowupRuleDraft): {
  ok: true;
  rule: Required<
    Pick<
      FollowupRuleDraft,
      | 'key'
      | 'triggerKind'
      | 'title'
      | 'enabled'
      | 'paused'
      | 'scope'
      | 'conditions'
      | 'cooldownHours'
      | 'dedupeKeyTemplate'
      | 'requiresApproval'
      | 'actionKind'
      | 'allowFinancialMutation'
      | 'allowExternalMessaging'
    >
  >;
} | { ok: false; code: string; message: string } {
  const key = (input.key ?? '').trim();
  if (!/^[a-z][a-z0-9._-]{1,63}$/.test(key)) {
    return { ok: false, code: 'RULE_KEY_INVALID', message: 'key must be lowercase slug 2..64 chars' };
  }
  if (!(FOLLOWUP_TRIGGERS as readonly string[]).includes(input.triggerKind)) {
    return { ok: false, code: 'TRIGGER_INVALID', message: `triggerKind must be one of ${FOLLOWUP_TRIGGERS.join(', ')}` };
  }
  const title = (input.title ?? '').trim();
  if (title.length < 3 || title.length > 160) {
    return { ok: false, code: 'TITLE_INVALID', message: 'title must be 3..160 characters' };
  }
  const actionKind = (input.actionKind ?? 'INTERNAL_TASK') as FollowupActionKind;
  if (!(FOLLOWUP_ACTIONS as readonly string[]).includes(actionKind)) {
    return { ok: false, code: 'ACTION_INVALID', message: 'actionKind must be INTERNAL_TASK or APPROVED_NOTIFICATION' };
  }
  if (input.allowFinancialMutation === true) {
    return {
      ok: false,
      code: 'FINANCIAL_MUTATION_FORBIDDEN',
      message: 'Automated financial mutations are forbidden without separate founder authorization',
    };
  }
  if (input.allowExternalMessaging === true) {
    return {
      ok: false,
      code: 'EXTERNAL_MESSAGING_FORBIDDEN',
      message: 'Live external messaging is forbidden in this slice — use APPROVED_NOTIFICATION drafts only',
    };
  }
  const cooldownHours = Number(input.cooldownHours ?? 168);
  if (!Number.isFinite(cooldownHours) || cooldownHours < 1 || cooldownHours > 24 * 365) {
    return { ok: false, code: 'COOLDOWN_INVALID', message: 'cooldownHours must be 1..8760' };
  }
  return {
    ok: true,
    rule: {
      key,
      triggerKind: input.triggerKind,
      title,
      enabled: input.enabled === true, // default OFF
      paused: input.paused === true,
      scope: input.scope ?? {},
      conditions: input.conditions ?? {},
      cooldownHours,
      dedupeKeyTemplate: (input.dedupeKeyTemplate ?? '{triggerKind}:{targetRef}').slice(0, 120),
      requiresApproval: input.requiresApproval !== false, // default require approval
      actionKind,
      allowFinancialMutation: false,
      allowExternalMessaging: false,
    },
  };
}

export function buildIdempotencyKey(template: string, triggerKind: string, targetRef: string, bucketDay: string): string {
  return template
    .replaceAll('{triggerKind}', triggerKind)
    .replaceAll('{targetRef}', targetRef)
    .replaceAll('{day}', bucketDay)
    .slice(0, 200);
}

export interface FollowupEvalFacts {
  registrationComplete?: boolean;
  trialEndsAt?: string | null;
  firstUsageAt?: string | null;
  paying?: boolean;
  lastMeaningfulUsageAt?: string | null;
  renewalDueAt?: string | null;
  failedPaymentAt?: string | null;
  demoAt?: string | null;
  demoCompleted?: boolean;
  prospectStage?: string | null;
  prospectUpdatedAt?: string | null;
  activityAvailable?: boolean;
  /** CS application activatedAt or connection liveAt — never invented. */
  activatedAt?: string | null;
  liveAt?: string | null;
  createdAt?: string | null;
  credentialExpiresOn?: string | null;
  credentialFactsAvailable?: boolean;
  supportSlaBreached?: boolean;
  supportSlaAvailable?: boolean;
  migrationAssessmentStatus?: string | null;
  reEngagedAt?: string | null;
}

export function triggerMatches(
  triggerKind: FollowupTriggerKind,
  facts: FollowupEvalFacts,
  now: Date = new Date(),
  conditions: Record<string, unknown> = {},
): { match: boolean; reason: string } {
  const dayMs = 86_400_000;
  const nearingDays = Number(conditions.nearingDays ?? 7);
  const staleDays = Number(conditions.staleDays ?? 14);
  const inactiveDays = Number(conditions.inactiveDays ?? 21);

  switch (triggerKind) {
    case 'REGISTRATION_INCOMPLETE':
    case 'ONBOARDING_INCOMPLETE':
      return facts.registrationComplete === false
        ? { match: true, reason: triggerKind }
        : { match: false, reason: 'REGISTRATION_COMPLETE_OR_UNKNOWN' };
    case 'NEW_PROVIDER': {
      const at = facts.activatedAt ?? facts.liveAt ?? null;
      if (!at) return { match: false, reason: 'NEW_PROVIDER_UNAVAILABLE' };
      const days = Math.floor((now.getTime() - Date.parse(at)) / dayMs);
      const windowDays = Number(conditions.newProviderDays ?? 14);
      return days >= 0 && days <= windowDays
        ? { match: true, reason: `NEW_PROVIDER_${days}D` }
        : { match: false, reason: 'NOT_NEW_PROVIDER' };
    }
    case 'TRIAL_NEARING': {
      if (!facts.trialEndsAt) return { match: false, reason: 'TRIAL_END_UNAVAILABLE' };
      const days = Math.floor((Date.parse(facts.trialEndsAt) - now.getTime()) / dayMs);
      return days >= 0 && days <= nearingDays
        ? { match: true, reason: `TRIAL_NEARING_${days}D` }
        : { match: false, reason: 'NOT_IN_NEARING_WINDOW' };
    }
    case 'TRIAL_EXPIRED': {
      if (!facts.trialEndsAt) return { match: false, reason: 'TRIAL_END_UNAVAILABLE' };
      return Date.parse(facts.trialEndsAt) < now.getTime()
        ? { match: true, reason: 'TRIAL_EXPIRED' }
        : { match: false, reason: 'TRIAL_STILL_ACTIVE' };
    }
    case 'NO_FIRST_USAGE':
      return facts.registrationComplete === true && !facts.firstUsageAt
        ? { match: true, reason: 'NO_FIRST_USAGE' }
        : { match: false, reason: 'USAGE_PRESENT_OR_NOT_REGISTERED' };
    case 'PAYING_INACTIVE': {
      if (!facts.paying) return { match: false, reason: 'NOT_PAYING' };
      if (facts.activityAvailable === false) return { match: false, reason: 'ACTIVITY_UNKNOWN_NO_INVENT' };
      if (!facts.lastMeaningfulUsageAt) return { match: false, reason: 'ACTIVITY_UNKNOWN_NO_INVENT' };
      const days = Math.floor((now.getTime() - Date.parse(facts.lastMeaningfulUsageAt)) / dayMs);
      return days > inactiveDays ? { match: true, reason: `PAYING_INACTIVE_${days}D` } : { match: false, reason: 'STILL_ACTIVE' };
    }
    case 'RENEWAL_UPCOMING': {
      if (!facts.renewalDueAt) return { match: false, reason: 'RENEWAL_UNAVAILABLE' };
      const days = Math.floor((Date.parse(facts.renewalDueAt) - now.getTime()) / dayMs);
      return days >= 0 && days <= nearingDays
        ? { match: true, reason: `RENEWAL_UPCOMING_${days}D` }
        : { match: false, reason: 'NOT_IN_RENEWAL_WINDOW' };
    }
    case 'FAILED_PAYMENT':
      return facts.failedPaymentAt
        ? { match: true, reason: 'FAILED_PAYMENT_RECORDED' }
        : { match: false, reason: 'NO_FAILED_PAYMENT' };
    case 'DEMO_NO_SHOW': {
      if (!facts.demoAt || facts.demoCompleted) return { match: false, reason: 'NO_DEMO_OR_COMPLETED' };
      return Date.parse(facts.demoAt) < now.getTime()
        ? { match: true, reason: 'DEMO_NO_SHOW' }
        : { match: false, reason: 'DEMO_NOT_YET_DUE' };
    }
    case 'PROSPECT_STALE': {
      if (!facts.prospectUpdatedAt) return { match: false, reason: 'NO_PROSPECT' };
      if (facts.prospectStage === 'CONVERTED' || facts.prospectStage === 'LOST') {
        return { match: false, reason: 'TERMINAL_STAGE' };
      }
      const days = Math.floor((now.getTime() - Date.parse(facts.prospectUpdatedAt)) / dayMs);
      return days >= staleDays ? { match: true, reason: `PROSPECT_STALE_${days}D` } : { match: false, reason: 'PROSPECT_FRESH' };
    }
    case 'MIGRATION_BLOCKED': {
      if (facts.migrationAssessmentStatus == null && facts.prospectStage == null) {
        return { match: false, reason: 'MIGRATION_FACTS_UNAVAILABLE' };
      }
      if (facts.prospectStage !== 'MIGRATION_ASSESSMENT') {
        return { match: false, reason: 'NOT_IN_MIGRATION_ASSESSMENT' };
      }
      if (facts.migrationAssessmentStatus !== 'IN_PROGRESS') {
        return { match: false, reason: 'MIGRATION_NOT_IN_PROGRESS' };
      }
      if (!facts.prospectUpdatedAt) return { match: false, reason: 'MIGRATION_FACTS_UNAVAILABLE' };
      const days = Math.floor((now.getTime() - Date.parse(facts.prospectUpdatedAt)) / dayMs);
      return days >= staleDays
        ? { match: true, reason: `MIGRATION_BLOCKED_${days}D` }
        : { match: false, reason: 'MIGRATION_STILL_FRESH' };
    }
    case 'CREDENTIAL_EXPIRING': {
      if (facts.credentialFactsAvailable !== true) {
        return { match: false, reason: 'CREDENTIAL_FACTS_UNAVAILABLE' };
      }
      if (!facts.credentialExpiresOn) return { match: false, reason: 'NO_EXPIRING_CREDENTIAL' };
      const days = Math.floor((Date.parse(facts.credentialExpiresOn) - now.getTime()) / dayMs);
      return days <= nearingDays
        ? { match: true, reason: days < 0 ? 'CREDENTIAL_EXPIRED' : `CREDENTIAL_EXPIRING_${days}D` }
        : { match: false, reason: 'CREDENTIAL_NOT_NEARING' };
    }
    case 'SUPPORT_SLA_BREACH': {
      if (facts.supportSlaAvailable !== true) {
        return { match: false, reason: 'SUPPORT_SLA_UNAVAILABLE' };
      }
      return facts.supportSlaBreached === true
        ? { match: true, reason: 'SUPPORT_SLA_BREACH' }
        : { match: false, reason: 'NO_SUPPORT_SLA_BREACH' };
    }
    case 'CUSTOMER_REACTIVATED': {
      if (facts.reEngagedAt) {
        const days = Math.floor((now.getTime() - Date.parse(facts.reEngagedAt)) / dayMs);
        const windowDays = Number(conditions.reactivatedDays ?? 14);
        return days >= 0 && days <= windowDays
          ? { match: true, reason: `CUSTOMER_REACTIVATED_${days}D` }
          : { match: false, reason: 'REACTIVATION_OUTSIDE_WINDOW' };
      }
      if (facts.prospectStage === 'RE_ENGAGING') {
        return { match: true, reason: 'CUSTOMER_REACTIVATED_STAGE' };
      }
      return { match: false, reason: 'REACTIVATION_FACTS_UNAVAILABLE' };
    }
    default:
      return { match: false, reason: 'UNKNOWN_TRIGGER' };
  }
}

export function inCooldown(
  lastRunAt: Date | null | undefined,
  cooldownHours: number,
  now: Date = new Date(),
): boolean {
  if (!lastRunAt) return false;
  return now.getTime() - lastRunAt.getTime() < cooldownHours * 3_600_000;
}

export const DEFAULT_FOLLOWUP_RULE_SEEDS: ReadonlyArray<FollowupRuleDraft> = [
  {
    key: 'registration-incomplete',
    triggerKind: 'REGISTRATION_INCOMPLETE',
    title: 'Complete provider registration',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
  },
  {
    key: 'trial-nearing',
    triggerKind: 'TRIAL_NEARING',
    title: 'Trial nearing expiry — CS check-in',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
    conditions: { nearingDays: 7 },
  },
  {
    key: 'trial-expired',
    triggerKind: 'TRIAL_EXPIRED',
    title: 'Trial expired — retention follow-up',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
  },
  {
    key: 'no-first-usage',
    triggerKind: 'NO_FIRST_USAGE',
    title: 'Registered but no first usage',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
  },
  {
    key: 'paying-inactive',
    triggerKind: 'PAYING_INACTIVE',
    title: 'Paying org inactive — success outreach',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
    conditions: { inactiveDays: 21 },
  },
  {
    key: 'renewal-upcoming',
    triggerKind: 'RENEWAL_UPCOMING',
    title: 'Renewal upcoming',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
    conditions: { nearingDays: 14 },
  },
  {
    key: 'failed-payment',
    triggerKind: 'FAILED_PAYMENT',
    title: 'Failed payment follow-up',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
  },
  {
    key: 'new-provider',
    triggerKind: 'NEW_PROVIDER',
    title: 'New provider welcome check-in',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
    conditions: { newProviderDays: 14 },
  },
  {
    key: 'onboarding-incomplete',
    triggerKind: 'ONBOARDING_INCOMPLETE',
    title: 'Incomplete onboarding follow-up',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
  },
  {
    key: 'migration-blocked',
    triggerKind: 'MIGRATION_BLOCKED',
    title: 'Migration assessment stalled',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
    conditions: { staleDays: 14 },
  },
  {
    key: 'credential-expiring',
    triggerKind: 'CREDENTIAL_EXPIRING',
    title: 'Credential expiring — CS follow-up',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
    conditions: { nearingDays: 14 },
  },
  {
    key: 'support-sla-breach',
    triggerKind: 'SUPPORT_SLA_BREACH',
    title: 'Support SLA breach follow-up',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
  },
  {
    key: 'customer-reactivated',
    triggerKind: 'CUSTOMER_REACTIVATED',
    title: 'Reactivated customer check-in',
    requiresApproval: true,
    actionKind: 'INTERNAL_TASK',
    conditions: { reactivatedDays: 14 },
  },
];

/** Rule scope markets, when set, must include the target market. Empty scope matches every market. */
export function ruleAppliesToTargetMarket(
  ruleScope: Record<string, unknown> | null | undefined,
  targetMarket: string,
): boolean {
  if (!ruleScope || typeof ruleScope !== 'object') return true;
  const marketsRaw = ruleScope.markets ?? ruleScope.market ?? ruleScope.countries;
  if (marketsRaw == null) return true;
  const markets = (Array.isArray(marketsRaw) ? marketsRaw : [marketsRaw])
    .map((m) => String(m).trim().toUpperCase())
    .filter(Boolean);
  if (!markets.length) return true;
  return markets.includes(targetMarket.trim().toUpperCase()) || markets.includes('*');
}
