import { Controller, Param, Post, Req, Res } from '@nestjs/common';
import { Public } from '../common/auth';
import { PORT_DEFS } from './port-definitions';
import { PORT_DEADLINE_HEADER, PortError, portDeadlineAt, toPortError, wire, type PortName } from './port-contract';
import { callerAllowedForOp, isPortServed, portSecrets } from './port-config';
import { PortRegistry } from './port-registry';
import { PortStateStore } from './port-state-store';
import { execIdempotent } from './idempotent-exec';
import { IDEMPOTENCY_HEADER, PORT_MAX_SKEW_MS, bodyHash, verifyPortRequest } from './port-signing';

/**
 * Callee side of every port: POST /api/v1/internal/ports/:port/:op. Order of checks: port known and SERVED flag on (else 404, so a service with the flag
 * OFF is indistinguishable from one without the route), signature and timestamp skew (401), caller policy (403 CALLER_NOT_ALLOWED), nonce claimed once
 * (409 REPLAYED), idempotency key for mutating ops, then the registered handler. No bearer auth: the HMAC is the authentication; the caller name is
 * verified by the signature and authorised by `SEPARATION_PORT_ALLOWED_CALLERS` (+ per-op `SEPARATION_PORT_OP_ALLOWED_CALLERS`, Q-807: the scoped
 * `patient-identity.offboardingRevokeAccess` fails closed unless both lists are non-empty and contain the caller; malformed config is also 403).
 */
@Controller('internal/ports')
export class PortServerController {
  constructor(private readonly registry: PortRegistry, private readonly store: PortStateStore) {}

  @Public() @Post(':port/:op')
  async handle(@Param('port') port: string, @Param('op') op: string, @Req() req: any, @Res() res: any) {
    const receivedAtMs = Date.now(); // callee clock: the deadline of this call is measured from here, never from a caller timestamp
    const send = (status: number, body: unknown) => res.status(status).json(body);
    const def = PORT_DEFS[port as PortName];
    if (!def || !def.ops[op] || !isPortServed(port as PortName)) return send(404, { code: 'PORT_NOT_SERVED' });
    const opDef = def.ops[op];
    const raw: string = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body ?? {});
    const path = `/api/v1/internal/ports/${port}/${op}`;
    const secrets = portSecrets();
    const v = verifyPortRequest({ headers: req.headers, method: 'POST', path, body: raw, secrets });
    if (!v.ok) return send(401, { code: v.reason === 'stale_timestamp' ? 'STALE_TIMESTAMP' : 'BAD_SIGNATURE' });
    { let allowed = false; try { allowed = callerAllowedForOp(port as PortName, op, v.caller); } catch { allowed = false; } if (!allowed) return send(403, { code: 'CALLER_NOT_ALLOWED' }); }
    if (!(await this.store.claim(`nonce:${v.nonce}`, PORT_MAX_SKEW_MS * 2 + 5000, { state: 'DONE', bodyHash: '', status: 200, body: null }))) return send(409, { code: 'REPLAYED' });
    const keyHeader = req.headers[IDEMPOTENCY_HEADER];
    const key = (Array.isArray(keyHeader) ? keyHeader[0] : keyHeader)?.toString().trim() || undefined;
    if (opDef.mutating && !key) return send(400, { code: 'IDEMPOTENCY_KEY_REQUIRED' });
    let input: unknown;
    try { input = raw ? JSON.parse(raw) : {}; } catch { return send(400, { code: 'BAD_JSON' }); }
    try {
      const hash = opDef.hashBody ? opDef.hashBody(input, raw, { secret: secrets[v.secretIndex], idempotencyKey: key }) : bodyHash(raw); // default = today's plain sha256; an op with a secret in its body supplies a keyed hash
      const deadlineAtMs = portDeadlineAt(req.headers[PORT_DEADLINE_HEADER], receivedAtMs);
      const r = await execIdempotent(this.store, `${port}.${op}`, opDef.mutating ? key : undefined, hash, async () => this.registry.get(port as PortName, op)(input, { port: port as PortName, op, idempotencyKey: key, remote: true, caller: v.caller, receivedAtMs, deadlineAtMs }), opDef.idempotency?.(input));
      res.setHeader('x-idempotent-replay', r.replayed ? 'true' : 'false');
      return send(200, { result: wire(r.body) });
    } catch (e0) {
      const e = toPortError(e0); // a contract refusal (DirectSendInputError) raised outside execIdempotent, e.g. by hashBody, is a 4xx too
      if (e instanceof PortError) {
        const ra = e.status === 429 && typeof e.extra?.retryAfterSec === 'number' ? Math.max(1, Math.ceil(e.extra.retryAfterSec)) : undefined;
        if (ra !== undefined) res.setHeader('Retry-After', String(ra)); // the transport reads only the header
        return send(e.status, { code: e.code, ...(e.extra ? { extra: e.extra } : {}), ...(e.domain ? { domain: true } : {}) });
      }
      return send(500, { code: 'PORT_HANDLER_FAILED' }); // detail stays in the callee log, never on the wire
    }
  }
}
