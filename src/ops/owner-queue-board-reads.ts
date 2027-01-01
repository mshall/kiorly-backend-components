import { ApiError } from '../common/errors';
import type { AuthUser } from '../common/auth';
import { encodeWire, type PortName } from '../service-ports/service-ports-public';
import {
  OWNER_BOARD_ERROR, OWNER_BOARD_OP, OWNER_BOARD_PORT,
  OwnerBoardInputError, OwnerBoardUnavailableError,
  assertOwnerBoardInput, assertOwnerBoardResult, ownerBoardRemoteMode,
  type OwnerBoardAnswer,
} from '../common/ports/owner-board-port';
import { parseFilters, type QueueFilters } from './ops-queue-board';

export interface OwnerQueueBoardLocal { board(u: AuthUser, f: QueueFilters, now?: Date): Promise<unknown>; }
export interface OwnerQueueBoardReadsDeps {
  board: OwnerQueueBoardLocal;
  remote?: { call(port: PortName, op: string, input: unknown): Promise<unknown> };
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

/** Maps the contract's plain typed errors to ApiError at the ops service boundary (400 BAD_INPUT / 503 UNAVAILABLE, fixed messages). */
export function ownerQueueBoardApiError(e: unknown): unknown {
  if (e instanceof OwnerBoardInputError) return new ApiError(400, OWNER_BOARD_ERROR.BAD_INPUT, 'Invalid owner board query');
  if (e instanceof OwnerBoardUnavailableError) return new ApiError(503, OWNER_BOARD_ERROR.UNAVAILABLE, 'Owner board source unavailable');
  return e;
}

/**
 * Q-139 group 9 client for the dedicated `owner-read-platform.opsQueueBoard` owner op (ruling `20260101T0926Z`; Q-1139 R2/R3/N6).
 * - DEFAULT OFF: `ownerBoardRemoteMode` false -> LOCAL, **exactly today's controller path byte for byte**: the raw query object goes straight to
 *   `parseFilters` (so unknown keys, empty values and repeated params are ignored the same way as today), `board()` runs with the owner clock and
 *   its raw answer is returned unchanged (no closed-input rejection and no strict projection are added on the local path), and today's errors
 *   propagate unchanged. The controller stays the caller of that path until a consumer adopts this wrapper.
 * - REMOTE ON: calls the owner op over the existing signed service-to-service port with the closed input (caller sub/roles/assignments + the four
 *   filters). The answer is checked by the strict projection. ANY port error (4xx, 5xx, timeout, malformed answer) or a missing remote client fails
 *   closed 503 `OWNER_BOARD_UNAVAILABLE`; there is NO local fallback. Malformed input is 400 `OWNER_BOARD_BAD_INPUT` before any call. An invalid
 *   remote flag value fails closed 503 before any call.
 * - Errors leaving `read` are ApiError instances for the contract's own refusals (400/503) so a consumer cannot forget to map them (Q-1139 N6);
 *   local-path errors keep today's types (e.g. `parseFilters`/board ApiErrors).
 * - Q-1140 D1-D3 notes: the OFF path passes the injected `env` (never `process.env` directly) to `parseFilters`; a null `user.assignments`
 *   is normalized to absent for REMOTE so it means flat roles in both modes; the OFF raw answer is cast to `OwnerBoardAnswer` for the
 *   consumer's convenience and is NOT projected — a consumer must not assume projection when OFF (REMOTE validates with `assertOwnerBoardResult`).
 */
export class OwnerQueueBoardReads {
  constructor(private readonly deps: OwnerQueueBoardReadsDeps) {}

  async read(user: AuthUser, rawFilters: Record<string, unknown> = {}, env: Record<string, string | undefined> = this.deps.env ?? process.env): Promise<OwnerBoardAnswer> {
    let remoteMode: boolean;
    try { remoteMode = ownerBoardRemoteMode(env); } catch (e) { throw ownerQueueBoardApiError(e); } // invalid flag -> ApiError 503 before any call
    if (!remoteMode) {
      const filters = parseFilters(rawFilters ?? {}, user.roles, env, user.assignments);
      return (await this.deps.board.board(user, filters, this.deps.now ? this.deps.now() : new Date())) as OwnerBoardAnswer;
    }
    try {
      // Q-1140 D2: AuthUser.assignments is typed optional (not nullable), but a runtime user may carry null; OFF passes it to parseFilters
      // which reads null as flat roles, so REMOTE omits it instead of failing closed 400. (The closed wire input still refuses an explicit null.)
      const caller = { sub: user.sub, roles: user.roles, ...(user.assignments != null ? { assignments: user.assignments } : {}) };
      const input = assertOwnerBoardInput({ caller, filters: rawFilters ?? {} });
      if (!this.deps.remote) throw new OwnerBoardUnavailableError();
      const answer = await this.deps.remote.call(OWNER_BOARD_PORT, OWNER_BOARD_OP, encodeWire(input));
      return assertOwnerBoardResult(answer);
    } catch (e) {
      if (e instanceof OwnerBoardInputError || e instanceof OwnerBoardUnavailableError) throw ownerQueueBoardApiError(e);
      throw ownerQueueBoardApiError(new OwnerBoardUnavailableError()); // any port error / malformed answer -> 503 ApiError, no local fallback
    }
  }
}
