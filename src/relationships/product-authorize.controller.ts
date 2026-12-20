import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/auth';
import { ProductKeyGuard, RequiresFlag } from '../control-plane/control-plane-public';
import { OrganizationRegistryService } from '../organization-registry/organization-registry-public';
import { PrismaService } from '../prisma/prisma.service';
import { IdentitySupport } from './identity-support.service';
import { ProductAuthorizeDto } from './relationships.dto';

/**
 * The same decision as /identity/authorize, asked by a product's server. Product-key HMAC (a product's user token carries
 * the product audience and is never accepted here), local ids resolved only through the product's own ACTIVE mappings.
 */
@ApiTags('identity')
@Controller('identity/authorize')
@RequiresFlag('kiorly.identity_relationships')
export class ProductAuthorizeController {
  constructor(private readonly support: IdentitySupport, private readonly registry: OrganizationRegistryService, private readonly prisma: PrismaService) {}

  @Public() @UseGuards(ProductKeyGuard) @Post('product') @HttpCode(200)
  @ApiOperation({ summary: 'A product asks whether a person may do something in one of its organisations' })
  @ApiOkResponse({ schema: { type: 'object', required: ['allowed', 'reasons'], properties: { allowed: { type: 'boolean' }, reasons: { type: 'array', items: { type: 'string' } } } } })
  async product(@Req() req: { product?: string }, @Body() b: ProductAuthorizeDto) {
    const product = String(req.product).toUpperCase().replace(/-/g, '_');
    // A tenant's own ids are mapped under that tenant, product-wide ids under ''.
    const resolve = async (kind: 'ORGANIZATION' | 'BRANCH', localId: string) =>
      (await this.registry.resolveMapping(kind, product, localId, b.localOrgId)) ?? this.registry.resolveMapping(kind, product, localId);
    const organizationId = await resolve('ORGANIZATION', b.localOrgId);
    const branchId = b.localBranchId ? await resolve('BRANCH', b.localBranchId) : undefined;
    if (!organizationId || branchId === null) return { allowed: false, reasons: ['UNMAPPED'] };
    const d = await this.support.authorize(this.prisma, b.sub, b.permission, { organizationId, ...(branchId ? { branchId } : {}) }, new Date(), b.purpose);
    return { allowed: d.allowed, reasons: d.reasons };
  }
}
