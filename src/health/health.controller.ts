import { Controller, ForbiddenException, Get, Inject, Optional, Req, ServiceUnavailableException } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/auth';
import { hasInternalHealthAccess } from '../common/internal-access';
import { PrismaService } from '../prisma/prisma.service';
import { FlagDefinitionSyncService } from '../control-plane/control-plane-public';
import { providerStatus } from '../common/providers/startup';
import { leadSigningStatus } from '../common/lead-signing';
import { LiveDto, ProvidersDto, ReadyDto } from './health.dto';
import { READINESS_CHECKS, runReadinessChecks, type ReadinessCheck, type ReadinessOutcome } from './readiness-check';

@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly defSync?: FlagDefinitionSyncService,
    /** E2-T2: optional extra checks (auth keys, schema gate). Absent or empty, the answers below are exactly the previous ones. */
    @Optional() @Inject(READINESS_CHECKS) private readonly checks?: ReadinessCheck[],
  ) {}

  @ApiOkResponse({ type: LiveDto })

  @Public() @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Active mode of every external provider (mock|real), the vendor in use and whether its required variables are present. Never returns a secret or value. */
  @ApiOkResponse({ type: ProvidersDto })
  @Public() @Get('providers')
  providers(@Req() req: { headers?: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }) {
    // KX-PT-L2: the provider directory is for the VPC / operators, not for the internet
    if (!hasInternalHealthAccess(req)) throw new ForbiddenException({ code: 'INTERNAL_ONLY', message: 'Provider status is available to internal callers only' });
    return { providers: providerStatus() };
  }

  @ApiOkResponse({ type: ReadyDto })

  @Public() @Get('ready')
  async ready(@Req() req: { headers?: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }) {
    let outcome: ReadinessOutcome | undefined;
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      if (this.checks?.length) outcome = await runReadinessChecks(this.checks);
      if (!outcome || outcome.ok) {
        // KX-PT-L2: the public answer says only that the process is ready; modes, vendors and the lead-signing state go to internal callers
        if (!hasInternalHealthAccess(req)) return { status: 'ready' };
        return { status: 'ready', db: 'up', providers: providerStatus(), leadSigning: leadSigningStatus(), flagDefinitions: this.defSync?.getStatus() ?? null, ...(outcome ? { checks: outcome.results } : {}) };
      }
    } catch {
      throw new ServiceUnavailableException({ code: 'NOT_READY', message: 'database unavailable' });
    }
    // E2-T2: a required dependency is down. Distinct stable code (AUTH_UNAVAILABLE, SCHEMA_BEHIND, NOT_READY); check names only for internal callers.
    throw new ServiceUnavailableException({ code: outcome.code, message: 'A required dependency is not ready', ...(hasInternalHealthAccess(req) ? { checks: outcome.results } : {}) });
  }
}
