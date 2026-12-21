import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { ApiError, notFound } from '../common/errors';
import { PgRateLimiter, SlidingWindowLimiter, type RateLimiter } from '../common/rate-limit';
import { applyPersona, applyPicks, applyReset, conversionPreview, isExpired, newTenant, readTenant, remaining, type Outcome, type SandboxTenant } from './sandbox-tenant';

const HOUR = 60 * 60_000;
const tooMany = (retryAfterSec: number) => new ApiError(429, 'RATE_LIMITED', 'Too many requests, try again later', { retryAfterSec });
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const REFUSAL: Record<string, [number, string]> = { EXPIRED: [410, 'SANDBOX_EXPIRED'], BAD_SECTOR: [400, 'VALIDATION_FAILED'], BAD_PICKS: [400, 'VALIDATION_FAILED'], BAD_PERSONA: [400, 'VALIDATION_FAILED'], STEP_QUOTA: [429, 'SANDBOX_STEP_QUOTA'], RESET_QUOTA: [429, 'SANDBOX_RESET_QUOTA'] };

/** Synthetic, TTL-bound prospect sandboxes. The resume token is shown once; only its SHA-256 is stored. */
@Injectable()
export class SandboxService {
  private readonly log = new Logger('sandbox');
  private limiter: RateLimiter;
  protected now: () => Date = () => new Date();
  constructor(private readonly prisma: PrismaService) {
    this.limiter = process.env.RATE_LIMIT_STORE === 'memory' ? new SlidingWindowLimiter() : new PgRateLimiter(prisma as never);
  }
  private async limit(key: string, limit: number) { const r = await this.limiter.hit(`sandbox:${key}`, limit, HOUR); if (!r.ok) throw tooMany(r.retryAfterSec); }
  private view(t: SandboxTenant) { return { tenant: t, remaining: remaining(t) }; }

  async create(ip: string | undefined) {
    await this.limit(`create:${ip ?? 'anon'}`, 10);
    if (Math.random() < 0.05) void this.purgeExpired().catch(() => undefined); // opportunistic TTL cleanup
    const now = this.now(); const token = randomBytes(32).toString('base64url');
    const tenant = newTenant(now, randomBytes(4).toString('hex'));
    await this.prisma.publicSandboxTenant.create({ data: { tokenHash: hashOf(token), tenant: tenant as never, expiresAt: new Date(tenant.expiresAt) } });
    return { token, ...this.view(tenant) };
  }

  private async load(token: string) {
    if (!TOKEN.test(token)) throw notFound('NOT_FOUND', 'Sandbox not found');
    await this.limit(`use:${hashOf(token).slice(0, 16)}`, 600);
    const row = await this.prisma.publicSandboxTenant.findUnique({ where: { tokenHash: hashOf(token) } });
    const tenant = row ? readTenant(row.tenant) : null;
    if (!row || !tenant) throw notFound('NOT_FOUND', 'Sandbox not found');
    if (isExpired(tenant, this.now())) { await this.prisma.publicSandboxTenant.delete({ where: { id: row.id } }).catch(() => undefined); throw new ApiError(410, 'SANDBOX_EXPIRED', 'This sandbox expired; start a new one'); }
    return { row, tenant };
  }
  private async commit(rowId: string, out: Outcome) {
    if (!out.ok) { const [s, c] = REFUSAL[out.reason]!; throw new ApiError(s, c, out.reason === 'EXPIRED' ? 'This sandbox expired; start a new one' : `Sandbox refused: ${out.reason}`); }
    await this.prisma.publicSandboxTenant.update({ where: { id: rowId }, data: { tenant: out.tenant as never } });
    return this.view(out.tenant);
  }

  async resume(token: string) { const { tenant } = await this.load(token); return this.view(tenant); }
  async setPicks(token: string, body: { sector?: unknown; picks?: unknown }) { const { row, tenant } = await this.load(token); return this.commit(row.id, applyPicks(tenant, body.sector, body.picks, this.now())); }
  async setPersona(token: string, body: { persona?: unknown }) { const { row, tenant } = await this.load(token); return this.commit(row.id, applyPersona(tenant, body.persona, this.now())); }
  async reset(token: string) { const { row, tenant } = await this.load(token); return this.commit(row.id, applyReset(tenant, this.now())); }
  async preview(token: string) { const { tenant } = await this.load(token); return { id: tenant.id, ...conversionPreview(tenant) }; }
  async discard(token: string) { const { row } = await this.load(token); await this.prisma.publicSandboxTenant.delete({ where: { id: row.id } }); return { discarded: true }; }

  /** TTL cleanup; returns how many sandboxes were removed. */
  async purgeExpired(): Promise<number> { const r = await this.prisma.publicSandboxTenant.deleteMany({ where: { expiresAt: { lt: this.now() } } }); if (r.count) this.log.log(`purged ${r.count} expired sandboxes`); return r.count; }
}
