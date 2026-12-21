import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles, StepUp } from '../common/auth';
import { COM_APPROVE_ROLES, COM_READ_ROLES, COM_WRITE_ROLES } from './control-center-commercial-management';
import { ControlCenterCommercialManagementService } from './control-center-commercial-management.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };
const ARR = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } };

/**
 * Workstream C — Business Commercial Management Center (COM-01..15) + R11-14..17 lifecycle.
 * Business workspace; reuses site-plans / plan-price-proposals / offers / commercial-simulate.
 * No competing catalogue or ledger. Cognito default; no AI. Flag OFF by default.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/commercial-management')
export class ControlCenterCommercialManagementController {
  constructor(private readonly svc: ControlCenterCommercialManagementService) {}

  @Roles(...COM_READ_ROLES)
  @Get('catalogue')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'COM-01..15 Business Commercial Management: panel catalogue (Overview…Dental PlanPrice). Reuses Commerce Kernel / site-plans — no competing catalogue. OFF unless CONTROL_CENTER_COMMERCIAL_MANAGEMENT_ENABLED=true. R10-04 assignment-preserving ABAC.',
  })
  catalogue(@CurrentUser() u: AuthUser) {
    return this.svc.catalogue(u);
  }

  @Roles(...COM_READ_ROLES)
  @Get('overview')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'COM-01 Overview: packages, pending proposals, offers, Dental NO_ACTIVE_PRICE residual, deep-links to existing commercial surfaces.',
  })
  overview(@CurrentUser() u: AuthUser) {
    return this.svc.overview(u);
  }

  @Roles(...COM_READ_ROLES)
  @Get('dental')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'COM-15 Dental PlanPrice status (R10-15). Reads signed Dental /api/v1/marketplace/v1/plans when host is configured; otherwise NO_ACTIVE_PRICE — never invents Egypt prices (FA-11). Default market EG does not imply authorization (R10-04 ABAC).',
  })
  dental(@CurrentUser() u: AuthUser, @Query('market') market?: string) {
    return this.svc.dentalStatus(u, market ?? 'EG');
  }

  @Roles(...COM_READ_ROLES)
  @Get('change-history')
  @ApiOkResponse(ARR)
  @ApiOperation({
    summary:
      'COM-14 Change History: append-only KiorlyPlanPriceProposal rows (optional ?product=&status=&market=). Invalid product ⇒ 400; Radiology+Nursing allowed; assignment-preserving ABAC (R10-04).',
  })
  history(
    @CurrentUser() u: AuthUser,
    @Query('product') product?: string,
    @Query('status') status?: string,
    @Query('market') market?: string,
  ) {
    return this.svc.changeHistory(u, { product, status, market });
  }

  @Roles(...COM_WRITE_ROLES)
  @Post('proposals')
  @HttpCode(201)
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'COM-AT draft propose: proxies to existing plan-price maker path. Marketplace-only seats → 403 FORBIDDEN_WORKSPACE. Approve/reject stay on admin/kiorly-plans/proposals (StepUp + two-person).',
  })
  propose(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.svc.proposeDraft(u, body);
  }

  @Roles(...COM_READ_ROLES)
  @Get('lifecycle')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-14..17 lifecycle verb matrix: REAL domain commands vs residual UNAVAILABLE. No competing catalogue. Pause does not interrupt existing subscribers.' })
  lifecycle(@CurrentUser() u: AuthUser) {
    return this.svc.lifecycle(u);
  }

  @Roles(...COM_READ_ROLES)
  @Get('packages')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-14 list packages from existing SoRs (Clinic / Pharmacy / Lab / Dental). Radiology and Nursing stay UNAVAILABLE without a signed plans door. Never invents amounts.' })
  packages(@CurrentUser() u: AuthUser, @Query('product') product?: string, @Query('market') market?: string) {
    return this.svc.packages(u, { product, market });
  }

  @Roles(...COM_READ_ROLES)
  @Get('entitlements')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-14 read Clinic entitlements from the signed plans door. Writes use PUT on the same door and fail closed when it is not deployed.' })
  entitlements(
    @CurrentUser() u: AuthUser,
    @Query('product') product?: string,
    @Query('market') market?: string,
    @Query('planRef') planRef?: string,
  ) {
    return this.svc.entitlements(u, { product, market, planRef });
  }

  @Roles(...COM_WRITE_ROLES)
  @Post('packages/actions')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-14 package lifecycle: Clinic create/clone/entitlements use the signed plans door and fail closed when it is absent; edit/hide/pause use Clinic PATCH or Pharmacy/Lab content. Pause does not interrupt existing subscribers.' })
  packageAction(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.svc.packageAction(u, body);
  }

  @Roles(...COM_WRITE_ROLES)
  @Post('prices/validate')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-15 validate a monthly/annual PlanPrice draft (parsePriceInput). Writes nothing. Synthetic test amounts only — never invent Egypt prices.' })
  priceValidate(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.svc.priceValidate(u, body);
  }

  @Roles(...COM_READ_ROLES)
  @Post('prices/simulate')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-15 simulate a price change: plan-price preview + commercial-simulate. Mode SIMULATED; no writes; no live charges.' })
  priceSimulate(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.svc.priceSimulate(u, body);
  }

  @Roles(...COM_APPROVE_ROLES)
  @StepUp()
  @Post('proposals/:id/approve')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-15 independent approve + activate: proxies PlanPriceProposalService.approve (two-person, financialMutations gate, product publish).' })
  approveProposal(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b?: { note?: unknown }) {
    return this.svc.decideProposal(u, id, 'approve', b?.note);
  }

  @Roles(...COM_APPROVE_ROLES)
  @StepUp()
  @Post('proposals/:id/reject')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-15 independent reject of a pending PlanPrice proposal (two-person).' })
  rejectProposal(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b?: { note?: unknown }) {
    return this.svc.decideProposal(u, id, 'reject', b?.note);
  }

  @Roles(...COM_WRITE_ROLES)
  @Post('proposals/:id/withdraw')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-15 proposer withdraws a pending PlanPrice proposal.' })
  withdrawProposal(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.decideProposal(u, id, 'withdraw');
  }

  @Roles(...COM_READ_ROLES)
  @Get('offers')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 list offers from the existing offers SoR (never mutates PlanPrice).' })
  offers(@CurrentUser() u: AuthUser, @Query('market') market?: string) {
    return this.svc.listOffers(u, { market });
  }

  @Roles(...COM_WRITE_ROLES)
  @Post('offers/validate')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 validate a fixed or percentage offer body (parseOfferInput). Writes nothing.' })
  offerValidate(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.svc.offerValidate(u, body);
  }

  @Roles(...COM_WRITE_ROLES)
  @Post('offers')
  @HttpCode(201)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 draft an offer through OffersService.create. Nothing is published.' })
  offerDraft(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.svc.offerDraft(u, body);
  }

  @Roles(...COM_WRITE_ROLES)
  @Patch('offers/:id')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 edit a draft offer.' })
  offerEdit(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    return this.svc.offerEdit(u, id, body);
  }

  @Roles(...COM_READ_ROLES)
  @Post('offers/preview')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 simulate an offer against the live public catalogue. Writes nothing.' })
  offerPreviewBody(@CurrentUser() u: AuthUser, @Body() body: unknown, @Query('market') market?: string) {
    return this.svc.offerPreview(u, body, market);
  }

  @Roles(...COM_WRITE_ROLES)
  @Post('offers/:id/submit')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 submit / schedule a draft offer for independent approval.' })
  offerSubmit(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.offerVerb(u, id, 'submit');
  }

  @Roles(...COM_APPROVE_ROLES)
  @StepUp()
  @Post('offers/:id/approve')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 independent approve + activate an offer (two-person; future start; no overlap). Applies to NEW_SUBSCRIPTIONS only.' })
  offerApprove(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b?: { note?: unknown }) {
    return this.svc.offerVerb(u, id, 'approve', b);
  }

  @Roles(...COM_APPROVE_ROLES)
  @StepUp()
  @Post('offers/:id/reject')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 independent reject of a pending offer.' })
  offerReject(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b?: { note?: unknown }) {
    return this.svc.offerVerb(u, id, 'reject', b);
  }

  @Roles(...COM_WRITE_ROLES)
  @Post('offers/:id/withdraw')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 withdraw a draft or pending offer.' })
  offerWithdraw(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.offerVerb(u, id, 'withdraw');
  }

  @Roles(...COM_APPROVE_ROLES)
  @StepUp()
  @Post('offers/:id/pause')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 pause a published offer (rollback). New sales stop; prices and existing subscriptions untouched.' })
  offerPause(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b?: { note?: unknown }) {
    return this.svc.offerVerb(u, id, 'pause', b);
  }

  @Roles(...COM_READ_ROLES)
  @Post('offers/:id/expire')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 expire check: liveOffers / effectiveTo. A still-live offer is not silently expired.' })
  offerExpire(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.offerVerb(u, id, 'expire');
  }

  @Roles(...COM_READ_ROLES)
  @Post('eligibility')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-16 deterministic offer eligibility: market+product scope, effective dates, no stacking, mutual exclusion at publish. Amounts come from the public catalogue, never the client.' })
  eligibility(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.svc.eligibility(u, body);
  }

  @Roles(...COM_READ_ROLES)
  @Get('checkout-authority')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-17 price-to-checkout: public catalogue revision is the authority. Frontend is never the price authority. Existing contracts stay grandfathered on their PlanPrice version.' })
  checkoutAuthority(@CurrentUser() u: AuthUser, @Query('market') market?: string) {
    return this.svc.checkoutAuthority(u, market);
  }

  @Roles(...COM_READ_ROLES)
  @Post('checkout-quote')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-17 quote / subscription preview: resolveCommercial recalculates from the live public catalogue. Client amounts are discarded. No charge.' })
  checkoutQuote(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.svc.checkoutQuote(u, body);
  }

  @Roles(...COM_WRITE_ROLES)
  @Post('subscription-transition')
  @HttpCode(200)
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R11-17 trial/renewal/subscription transitions must call product Commerce Kernel commands. Marketplace has a billing READ door only — fail-closed UNAVAILABLE, never a Control Center row as SoR, never a live charge.' })
  subscriptionTransition(@CurrentUser() u: AuthUser, @Body() body: unknown) {
    return this.svc.subscriptionTransition(u, body);
  }
}
