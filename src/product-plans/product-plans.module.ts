import { Global, Module } from '@nestjs/common';
import { PRODUCT_PLANS_READ } from '../common/ports/product-plans.port';
import { SVC } from '../common/ports/service-handles';
import { ProductPlansClient } from './product-plans.client';

/**
 * Provides the signed read of Pharmacy, Lab and Dental plan prices once, for every service: the marketplace ops reads consume PRODUCT_PLANS_READ, the provider's
 * plan engine injects ProductPlansClient. It talks to the PRODUCTS (Pharmacy, Lab, Dental), not to the provider service, so it is shared code, not provider-owned.
 */
@Global()
@Module({ providers: [ProductPlansClient, { provide: PRODUCT_PLANS_READ, useExisting: ProductPlansClient }, { provide: SVC.productPlans, useExisting: ProductPlansClient }], exports: [ProductPlansClient, PRODUCT_PLANS_READ, SVC.productPlans] })
export class ProductPlansModule {}
