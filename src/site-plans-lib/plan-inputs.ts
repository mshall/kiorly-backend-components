import { Global, Module } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { SVC } from '../common/ports/service-handles';
import { modulesAgree, resolveCommercial } from './commercial-selection';
import { bestOffer, parseOfferInput } from './offers';
import { parsePriceInput } from './price-input';

/** Roles that may propose a plan price (ops and marketing). Library code: the owner service and every consumer decide "may this actor propose" the same way. */
export const ROLES_PROPOSE = ['ops_admin', 'super_admin', 'platform_owner', 'business_super_admin', 'kiorly_ops', 'kiorly_admin', 'marketing', 'kiorly_marketing'];
export const canProposePlanPrice = (u: Pick<AuthUser, 'roles'>) => u.roles.some((r) => ROLES_PROPOSE.includes(r));

/** The pure, synchronous commercial helpers behind SVC.commercial and SVC.planInputs. They are code, not a service: every service binds the same functions, nothing crosses the network. */
export const COMMERCIAL_HANDLE = { modulesAgree, resolveCommercial };
export const PLAN_INPUTS_HANDLE = { parsePriceInput, canProposePlanPrice, parseOfferInput, bestOffer };

@Global()
@Module({
  providers: [{ provide: SVC.commercial, useValue: COMMERCIAL_HANDLE }, { provide: SVC.planInputs, useValue: PLAN_INPUTS_HANDLE }],
  exports: [SVC.commercial, SVC.planInputs],
})
export class SitePlansLibModule {}

declare module '../common/ports/service-handles' {
  interface ServiceHandles {
    commercial: typeof COMMERCIAL_HANDLE;
    planInputs: typeof PLAN_INPUTS_HANDLE;
  }
}
