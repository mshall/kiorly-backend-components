import { DEFAULT_MARKET } from '../market/market-core-public';
import { FLAGS } from '@kiorly/contracts';
import { canonicalFlagKey } from '../control-plane/control-plane-public';

/**
 * Growth capability switches (ADR-023/024/025). The catalogue itself lives in control-plane/flag-catalogue.ts (and in @kiorly/contracts 1.10.0);
 * this file only names the keys the growth family guards, so services import constants instead of string literals.
 * Safety is never a flag: nothing here gates emergency routing, safety alerts or clinical messages.
 */
export const GROWTH_FLAG = {
  PROVIDER_LINKS: FLAGS.GROWTH_PROVIDER_LINKS,
  ATTRIBUTION: FLAGS.GROWTH_ATTRIBUTION,
  SSR_PUBLIC_PAGES: FLAGS.GROWTH_SSR_PUBLIC_PAGES,
  SEO_LANDING_PAGES: FLAGS.GROWTH_SEO_LANDING_PAGES,
  WIDGETS: FLAGS.GROWTH_WIDGETS,
  DEEP_LINKS: FLAGS.GROWTH_DEEP_LINKS,
  ANALYTICS_VISITOR: FLAGS.GROWTH_ANALYTICS_VISITOR,
  MARKETING_MESSAGING: FLAGS.GROWTH_MARKETING_MESSAGING,
  CAMPAIGNS: FLAGS.GROWTH_CAMPAIGNS,
  PATIENT_REFERRAL: FLAGS.GROWTH_PATIENT_REFERRAL,
  REWARDS: FLAGS.GROWTH_REWARDS,
  WHATSAPP_AI_ASSISTANT: canonicalFlagKey(FLAGS.KIOREX_WHATSAPP_AI_ASSISTANT), // the contracts constant still carries the legacy kiorex.* name
  EXPERIMENTS: FLAGS.GROWTH_EXPERIMENTS,
  // contracts 1.12.0 (GRW-P2-X1)
  CAMPAIGN_APPROVAL_REQUIRED: FLAGS.GROWTH_CAMPAIGN_APPROVAL_REQUIRED,
  PROVIDER_MARKETING_V2: FLAGS.GROWTH_PROVIDER_MARKETING_V2,
  ASSISTANT_REAL_MODEL: FLAGS.GROWTH_ASSISTANT_REAL_MODEL,
  LIFECYCLE_JOURNEYS: FLAGS.GROWTH_LIFECYCLE_JOURNEYS,
  REFERRAL_FRAUD_ENFORCE: FLAGS.GROWTH_REFERRAL_FRAUD_ENFORCE,
  // Rev 2.6 credit amendment
  PATIENT_CREDIT: FLAGS.GROWTH_PATIENT_CREDIT,
  REFUND_AS_CREDIT: FLAGS.GROWTH_REFUND_AS_CREDIT,
  FAMILY_CREDIT: FLAGS.GROWTH_FAMILY_CREDIT,
  SUPPORT_GOODWILL: FLAGS.GROWTH_SUPPORT_GOODWILL,
  SPONSORED_PROMOTIONS: FLAGS.GROWTH_SPONSORED_PROMOTIONS,
} as const;
/** GRW-P4-C: `growth.corporate` (launch-locked). Kept apart from GROWTH_FLAG until the unreleased contracts set (1.14.0) is vendored: growth-defaults.unit.spec.ts checks GROWTH_FLAG against the vendored tarball. It is mirrored in control-plane/flag-catalogue.ts and corporate-flag.unit.spec.ts proves it. */
export const CORPORATE_FLAG = 'growth.corporate' as const;
/** GRW-P4-D: `growth.loyalty` (launch-locked). Apart from GROWTH_FLAG for the same reason as CORPORATE_FLAG (the vendored contracts tarball does not carry it yet); mirrored in control-plane/flag-catalogue.ts and proved by loyalty-guard.unit.spec.ts. */
export const LOYALTY_FLAG = 'growth.loyalty' as const;
export type GrowthFlagKey = (typeof GROWTH_FLAG)[keyof typeof GROWTH_FLAG];

/** Flags that are launch-locked (effective only with human-recorded gate evidence, ADR-024). */
export const GROWTH_LAUNCH_LOCKED_FLAGS: readonly GrowthFlagKey[] = [
  GROWTH_FLAG.ANALYTICS_VISITOR, GROWTH_FLAG.MARKETING_MESSAGING, GROWTH_FLAG.PATIENT_REFERRAL, GROWTH_FLAG.REWARDS, GROWTH_FLAG.WHATSAPP_AI_ASSISTANT, GROWTH_FLAG.ASSISTANT_REAL_MODEL,
  GROWTH_FLAG.PATIENT_CREDIT, GROWTH_FLAG.REFUND_AS_CREDIT, GROWTH_FLAG.FAMILY_CREDIT, GROWTH_FLAG.SUPPORT_GOODWILL, GROWTH_FLAG.SPONSORED_PROMOTIONS,
];

/** Every growth table carries a market code; one live market today (EG). Code never branches on it: it is a column default and a config scope id. */
export const GROWTH_DEFAULT_MARKET = DEFAULT_MARKET;
