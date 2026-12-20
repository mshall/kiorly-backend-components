import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Matches } from 'class-validator';
import { AuthUser, CurrentUser } from '../common/auth';
import { METHOD_FAMILIES, PatientPayService } from './patient-pay.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
class PatientPayConfirmBody { @IsIn([...METHOD_FAMILIES]) method!: string; @IsOptional() @IsIn(['web', 'ios', 'android']) channel?: 'web' | 'ios' | 'android' }
class CountryQuery { @IsOptional() @IsString() @Matches(/^[A-Z]{2}$/) country?: string }

/**
 * Patient side of Kiorly Pay (WS5): own payments with the checkout action to render, the method families available for a payment (capability-driven, no provider
 * names), paying with a chosen family, own saved methods (list, revoke) and own refund status. Behind KX_PAY_ORCHESTRATION (default off: 403 FEATURE_DISABLED).
 * The redirect return is never trusted: a screen shows the state of GET me/payments/:id, which only a verified provider event or a status inquiry changes.
 */
@ApiTags('patient-pay')
@Controller('me')
export class PatientPayController {
  constructor(private readonly svc: PatientPayService) {}

  @ApiOkResponse(OBJ) @Get('payments/:id') @ApiOperation({ summary: 'Own payment: state, checkout action (pay-contract CheckoutAction), refunds' })
  view(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.view(u.sub, id); }

  @ApiOkResponse(OBJ) @Get('payments/:id/methods') @ApiOperation({ summary: 'Method families available for this payment now (capability registry); no provider names' })
  methods(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query() q: CountryQuery) { return this.svc.methods(u.sub, id, q.country); }

  @ApiOkResponse(OBJ) @Post('payments/:id/confirm') @HttpCode(200) @ApiOperation({ summary: 'Pay with a method family; returns the checkout action. Safe to repeat.' })
  confirm(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: PatientPayConfirmBody) { return this.svc.confirm(u.sub, id, b); }

  @ApiOkResponse(OBJ) @Get('saved-methods') @ApiOperation({ summary: 'Own saved payment methods (brand, last 4, expiry; never a card number or provider token)' })
  savedMethods(@CurrentUser() u: AuthUser) { return this.svc.savedMethods(u.sub); }

  @ApiOkResponse(OBJ) @Post('saved-methods/:id/revoke') @HttpCode(200) @ApiOperation({ summary: 'Remove an own saved method (it can no longer be charged)' })
  revoke(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.revokeSavedMethod(u.sub, id); }

  @ApiOkResponse(OBJ) @Get('refunds') @ApiOperation({ summary: 'Own refunds and their status' })
  refunds(@CurrentUser() u: AuthUser) { return this.svc.refunds(u.sub); }
}
