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
 * Q-139 group 9 client for the dedicated `owner-read-platform.opsQueueBoard` owner op (ruling `20260101T0926Z`).
 * - DEFAULT OFF: `ownerBoardRemoteMode` false -> LOCAL: the existing `OpsQueueBoardService.board()` runs in process, exactly today's behaviour
 *   (owner clock `new Date()`, `parseFilters` first, same audit write), and the answer is checked by the same strict projection.
 * - REMOTE ON: calls the owner op over the existing service-to-service port and returns the strictly projected answer. ANY port error or
 *   malformed answer is `OwnerBoardUnavailableError` (503); there is NO local fallback. An invalid remote flag value fails closed before
 *   any call. Input shape is validated (closed schema, 400) before either mode.
 */
export class OwnerQueueBoardReads {
  constructor(private readonly deps: OwnerQueueBoardReadsDeps) {}

  async read(user: AuthUser, rawFilters: Record<string, unknown> = {}, env: Record<string, string | undefined> = this.deps.env ?? process.env): Promise<OwnerBoardAnswer> {
    const input = assertOwnerBoardInput({
      caller: { sub: user.sub, roles: user.roles, ...(user.assignments !== undefined ? { assignments: user.assignments } : {}) },
      filters: rawFilters ?? {},
    });
    const remoteMode = ownerBoardRemoteMode(env); // invalid flag string -> OwnerBoardUnavailableError (503) before any call
    if (!remoteMode) {
      const filters = parseFilters(input.filters as Record<string, unknown>, input.caller.roles, env, input.caller.assignments as never);
      return assertOwnerBoardResult(await this.deps.board.board(user, filters, this.deps.now ? this.deps.now() : new Date()));
    }
    if (!this.deps.remote) throw new OwnerBoardUnavailableError();
    try {
      const answer = await this.deps.remote.call(OWNER_BOARD_PORT, OWNER_BOARD_OP, encodeWire(input));
      return assertOwnerBoardResult(answer);
    } catch (e) {
      if (e instanceof OwnerBoardInputError) throw e;
      throw new OwnerBoardUnavailableError();
    }
  }
}
