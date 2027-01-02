import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { SUPER_ADMIN_ROLES, type AuthUser } from '../common/auth';
import {
  OWNER_BOARD_BASE_ROLES, OWNER_BOARD_ERROR, OWNER_BOARD_OP, OWNER_BOARD_PORT,
  assertOwnerBoardInput, assertOwnerBoardResult, type OwnerBoardInput,
} from '../common/ports/owner-board-port';
import { encodeWire, isPortServed, PortError, PortRegistry } from '../service-ports/service-ports-public';
import { parseFilters, type QueueFilters } from './ops-queue-board';
import { OpsQueueBoardService } from './ops-queue-board.service';

/**
 * Q-139 group 9 (ops queue-board) — owner-side wiring of the dedicated `owner-read-platform.opsQueueBoard` op (coordinator ruling
 * `20260101T0926Z`, shape b). It lives in the ops module, not in service-ports: the handler needs the OpsQueueBoardService owner binding,
 * and service-ports must never import ops (module façade + cycle gates). The registry is resolved lazily with `ModuleRef.get(...,
 * { strict: false })` because PortRegistry is provided by ServicePortsModule, which is a sibling root only in the service entry points
 * that mount the ports; the monolith never mounts it and simply registers nothing.
 *
 * Default OFF (SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE): nothing is registered and today's controller behaviour is byte for byte unchanged.
 * Served: ONE closed owner op. Closed input; the owner re-checks the controller role allow-list (SUPER_ADMIN_ROLES plus
 * ops_admin/finance/support), runs parseFilters itself with its own clock and calls OpsQueueBoardService.board(), which writes the single
 * `internal.queue_board_viewed` audit row on the owner. The answer is strictly projected (numbers, ISO timestamps, known queue ids/enums,
 * route path only; no names, identifiers or free text). Bad input -> 400; no allowed role -> 403; bad filters -> 400/403; missing board
 * binding -> 503 OWNER_BINDING_UNAVAILABLE; throwing board or malformed answer -> 503 OWNER_BOARD_UNAVAILABLE. `dashboardRead` is NOT widened.
 * The remote call uses the existing signed service-to-service owner-port transport; the human caller identity travels in the closed input
 * and is re-checked here, so no new header or authentication scheme is invented.
 */
@Injectable()
export class OpsQueueBoardPortWiring implements OnModuleInit {
  constructor(
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly board?: OpsQueueBoardService,
  ) {}

  onModuleInit(): void {
    if (!isPortServed(OWNER_BOARD_PORT)) return; // default OFF: no registration, no behaviour change
    let registry: PortRegistry;
    try { registry = this.moduleRef.get(PortRegistry, { strict: false }); } catch { return; } // no port server in this composition (monolith)
    registry.register(OWNER_BOARD_PORT, OWNER_BOARD_OP, async (input: unknown) => {
      if (!isPortServed(OWNER_BOARD_PORT)) throw new PortError(404, 'PORT_NOT_SERVED', 'owner-read-platform is not served by this service');
      let q: OwnerBoardInput;
      try { q = assertOwnerBoardInput(input); } catch { throw new PortError(400, OWNER_BOARD_ERROR.BAD_INPUT, 'Owner board query is invalid'); }
      const allowed = [...SUPER_ADMIN_ROLES, ...OWNER_BOARD_BASE_ROLES];
      if (!q.caller.roles.some((r) => allowed.includes(r))) throw new PortError(403, OWNER_BOARD_ERROR.FORBIDDEN_ROLE, 'Caller has no queue-board role');
      let filters: QueueFilters;
      try {
        // Q-1140 D4: the seat's market scope is enforced only when a `market` filter is requested (parseFilters); without it the seat
        // rides to board() and does not narrow counts — byte-for-byte the same as today's queue-board controller.
        filters = parseFilters(q.filters as Record<string, unknown>, q.caller.roles, process.env, q.caller.assignments as never);
      } catch (e) {
        const status = typeof (e as { getStatus?: () => unknown })?.getStatus === 'function'
          ? (e as { getStatus: () => unknown }).getStatus()
          : (e as { status?: unknown })?.status;
        if (status === 403) throw new PortError(403, 'FORBIDDEN_COUNTRY', 'Market not allowed for this principal');
        if (status === 400) throw new PortError(400, 'FILTER_INVALID', 'Queue-board filters are invalid');
        throw e;
      }
      if (!this.board) throw new PortError(503, 'OWNER_BINDING_UNAVAILABLE');
      const user = { sub: q.caller.sub, roles: q.caller.roles, ...(q.caller.assignments !== undefined ? { assignments: q.caller.assignments } : {}) } as unknown as AuthUser;
      let raw: unknown;
      try { raw = await this.board.board(user, filters, new Date()); } catch { throw new PortError(503, OWNER_BOARD_ERROR.UNAVAILABLE, 'Owner board source is unavailable'); }
      try { return encodeWire(assertOwnerBoardResult(raw)); } catch { throw new PortError(503, OWNER_BOARD_ERROR.UNAVAILABLE, 'Owner board source is unavailable'); }
    });
  }
}
