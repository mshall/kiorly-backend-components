import { Module } from '@nestjs/common';
import { ProvidersController } from './providers.controller';
import { ProvidersModule } from './providers.module';

/**
 * The provider-adapters routes (`admin/provider-adapters`: overview, health, test, flip and the vendor webhook receiver) without the runtime (P12-31).
 * Controller-only: it provides nothing and uses the one `ProvidersService` that `ProvidersModule` exports. `ProvidersModule` keeps every runtime provider
 * and export, so the modules that import it (pay, patient, address, records) are unaffected. A service that does not own the adapters excludes this
 * root (S5 root exclusion); a monolith or the owner mounts it next to `ProvidersModule`.
 */
@Module({ imports: [ProvidersModule], controllers: [ProvidersController] })
export class ProvidersAdminModule {}
