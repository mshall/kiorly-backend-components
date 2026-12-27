import { Global, Module } from '@nestjs/common';
import { PolicyService } from './policy.service';

/**
 * The policy readers without the ops admin routes (P12-04).
 * Provides and exports `PolicyService` (the resolver and its cache) and declares NO controller, so a process that only
 * reads policy values in-process (the Provider's two readers) does not publish `GET /admin/policy`, `PUT` or `DELETE
 * /admin/policy/{key}` in its OpenAPI document. The admin routes belong to the policy owner (`PolicyModule`).
 * Mount this OR `PolicyModule` in one process, never both (both would provide a `PolicyService`).
 */
@Global()
@Module({ providers: [PolicyService], exports: [PolicyService] })
export class PolicyReadersModule {}
