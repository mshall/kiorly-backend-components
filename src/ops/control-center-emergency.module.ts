import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ControlCenterEmergencyGuard } from './control-center-emergency.guard';

/**
 * The Control Center emergency freeze for a service that serves gated admin routes WITHOUT importing OpsModule (the provider service: payments/refund, payouts/run, commissions, ...).
 * OpsModule registers the same guard for the marketplace; import this module (after AuthModule, so the user is set) in the other service. The guard keys on the route (method +
 * path template), not on a controller class, so every controller that serves a listed route is covered.
 */
@Module({ providers: [{ provide: APP_GUARD, useClass: ControlCenterEmergencyGuard }] })
export class ControlCenterEmergencyModule {}
