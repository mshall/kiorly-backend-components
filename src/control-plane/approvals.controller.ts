import { Body, Controller, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IsDateString, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import type { Response } from 'express';
import { AuthUser, CurrentUser, OpsOnly, StepUp, SuperAdminOnly } from '../common/auth';
import { ownsFlagProduct } from '../auth/flag-owner-public';
import { forbidden } from '../common/errors';
import { APPROVAL_JUSTIFICATIONS, APPROVAL_KINDS, APPROVAL_SCOPES } from './approval-gate';
import { ActorDirectoryService } from './actor-directory.service';
import { ApprovalsService } from './approvals.service';
import { FlagsService } from './flags.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const LIST = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } } as const;

class CreateApprovalBody {
  @IsIn([...APPROVAL_KINDS]) kind!: string;
  @IsString() @MaxLength(200) subjectKey!: string;
  @IsIn([...APPROVAL_SCOPES]) scope!: string;
  @IsOptional() @IsString() @MaxLength(200) scopeId?: string;
  @IsOptional() @IsString() @MaxLength(2) market?: string;
  @IsDateString() approvedOn!: string;
  @IsIn([...APPROVAL_JUSTIFICATIONS]) justificationCategory!: string;
  @IsOptional() @IsString() @MaxLength(500) justificationNote?: string;
  @IsOptional() @IsDateString() expiresAt?: string;
  @IsOptional() @IsString() @MaxLength(500) externalRef?: string;
}
class RevokeApprovalBody { @IsString() @MaxLength(500) reason!: string }

/** Internal approval tickets (auditable approval records). Creating or revoking needs a super admin with a fresh MFA step-up, like the gate itself. */
@ApiTags('control-plane')
@Controller('admin/approvals')
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService, private readonly flags: FlagsService, private readonly actors: ActorDirectoryService) {}

  private async allow(u: AuthUser) {
    const owners = await this.flags.ownerMap();
    return (key: string) => ownsFlagProduct(u.roles, owners.get(key) ?? 'all');
  }

  @ApiOkResponse(LIST) @OpsOnly() @Get()
  @ApiOperation({ summary: 'Approval tickets, filtered by flag, status (APPROVED, REVOKED, EXPIRED), approver, kind and date; ?format=csv exports for auditors' })
  @ApiQuery({ name: 'flag', required: false }) @ApiQuery({ name: 'status', required: false }) @ApiQuery({ name: 'approver', required: false }) @ApiQuery({ name: 'kind', required: false })
  @ApiQuery({ name: 'scope', required: false }) @ApiQuery({ name: 'from', required: false }) @ApiQuery({ name: 'to', required: false }) @ApiQuery({ name: 'format', required: false })
  async list(@CurrentUser() u: AuthUser, @Query() q: Record<string, string | undefined>, @Res({ passthrough: true }) res: Response) {
    const rows = await this.approvals.list({ flag: q.flag, status: q.status, approver: q.approver, kind: q.kind, scope: q.scope, from: q.from, to: q.to }, await this.allow(u));
    // Names resolved at read time; the stored ids stay in the rows (and in the CSV next to the names).
    const names = await this.actors.resolve(rows.flatMap((r) => [r.requestedBy, r.revokedBy ?? '']));
    const nameOf = (id: string | null) => (id ? names.get(id)?.displayName ?? id : null);
    const named = rows.map((r) => ({ ...r, requestedByName: nameOf(r.requestedBy), revokedByName: nameOf(r.revokedBy) }));
    if (q.format === 'csv') {
      res.setHeader('content-type', 'text/csv; charset=utf-8');
      res.setHeader('content-disposition', 'attachment; filename="approvals.csv"');
      return this.approvals.toCsv(named);
    }
    return named;
  }

  @ApiOkResponse(LIST) @OpsOnly() @Get(':id/audit')
  @ApiOperation({ summary: 'Append-only audit rows of one approval ticket' })
  async audit(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.approvals.audit(id);
  }

  @ApiCreatedResponse(OBJ) @SuperAdminOnly() @StepUp() @Post()
  @ApiOperation({ summary: 'Create an approval ticket. Records an approval only; it never records a gate or changes a flag value. The approver is the signed-in principal.' })
  async create(@CurrentUser() u: AuthUser, @Body() b: CreateApprovalBody) {
    const allow = await this.allow(u);
    if (!allow(b.subjectKey)) throw forbidden('FORBIDDEN_CONSOLE_SCOPE', 'This flag belongs to another console');
    return this.approvals.create(u, b);
  }

  @ApiOkResponse(OBJ) @SuperAdminOnly() @StepUp() @Post(':id/revoke') @HttpCode(200)
  @ApiOperation({ summary: 'Revoke an approval ticket (reason required). The only change a ticket can ever receive.' })
  async revoke(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: RevokeApprovalBody) {
    return this.approvals.revoke(u.sub, id, b.reason);
  }
}
