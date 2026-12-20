import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { OpsOnly } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
/** Heuristic marker: the registry has no explicit test flag, so seeded and synthetic organisations are recognised by their creator or name. */
export const isSyntheticOrg = (o: { createdBy: string; legalName: string; registrationAuthority: string }) =>
  /^(synthetic|seed|test|demo)/i.test(o.createdBy) || /^(synthetic|test|demo)\b|\[(test|synthetic)\]/i.test(o.legalName) || /^(TEST|SYNTH)/i.test(o.registrationAuthority);

/** Read-only, ops-only organisation picker for the Control Center (flag scope selects). Paginated; no contacts, addresses or registration numbers. */
@ApiTags('control-plane')
@Controller('admin/organisations')
export class AdminOptionsController {
  constructor(private readonly prisma: PrismaService, private readonly zoneReads: ZoneReads) {}

  @ApiOkResponse(OBJ) @OpsOnly() @Get('options')
  @ApiOperation({ summary: 'Organisation picker: id, display name, market, products (product-local ids) and a synthetic marker; ?q= search, ?cursor= and ?limit= (max 50)' })
  @ApiQuery({ name: 'q', required: false }) @ApiQuery({ name: 'market', required: false }) @ApiQuery({ name: 'cursor', required: false }) @ApiQuery({ name: 'limit', required: false })
  async options(@Query('q') q?: string, @Query('market') market?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    const take = Math.min(Math.max(Number(limit) || 25, 1), 50);
    const term = (q ?? '').trim().slice(0, 100);
    const rows = await this.zoneReads.of('MasterOrganization').findMany({
      where: { status: { not: 'MERGED' }, ...(market ? { market: market.toUpperCase() } : {}), ...(term ? { OR: [{ legalName: { contains: term, mode: 'insensitive' } }, { legalNameAr: { contains: term } }, { id: term }] } : {}) },
      orderBy: { id: 'asc' }, take: take + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, take);
    const maps = page.length ? await this.prisma.identityMapping.findMany({ where: { entityType: 'ORGANIZATION', canonicalId: { in: page.map((r) => r.id) }, status: 'ACTIVE' } }) : [];
    return {
      items: page.map((o) => ({
        id: o.id, name: o.legalName, nameAr: o.legalNameAr, market: o.market, status: o.status, isSynthetic: isSyntheticOrg(o),
        products: maps.filter((m) => m.canonicalId === o.id).map((m) => ({ product: m.product, localId: m.localId })),
      })),
      nextCursor: rows.length > take ? page[page.length - 1]!.id : null,
    };
  }
}
