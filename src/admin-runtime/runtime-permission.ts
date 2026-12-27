/**
 * Permission `runtime.read` for the Admin runtime endpoints (design 3.5, finding F10).
 *
 * There is no separate permission catalogue in this repository: authorisation is `@Roles(...)` over the internal seat table (`internal-roles.ts`). The permission
 * is therefore expressed as ONE named seat list that the controller decorator and the tests share. The list is deliberately minimal: platform operations seats only
 * (the platform owner and its legacy alias). Product supers, ops_admin, finance, support, growth, department and Business seats do not hold it.
 *
 * Widening this list is a security decision (it exposes artifact identity, schema versions and key ages): it needs its own reviewed change.
 */
export const RUNTIME_READ_PERMISSION = 'runtime.read' as const;

/**
 * Seats that hold `runtime.read`: the platform owner and its legacy alias (`PLATFORM_OWNER_ROLES` in `auth/internal-roles.ts`). A literal here, because a module may import
 * another module only through its `-public` file (module-facades spec); the authz spec pins this list equal to `PLATFORM_OWNER_ROLES`, so a drift fails there.
 */
export const RUNTIME_READ_SEATS: readonly string[] = Object.freeze(['platform_owner', 'super_admin']);

export function hasRuntimeRead(roles: readonly string[]): boolean {
  return roles.some((r) => RUNTIME_READ_SEATS.includes(r));
}
