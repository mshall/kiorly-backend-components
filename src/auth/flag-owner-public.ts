// Public façade for the pure flag-ownership table (D-34 flag governance).
// Keeps module-boundary imports out of auth internals without pulling the Nest auth module.
// AH-D1 stage 1 (additive): `flagConsoleOf` and `ownsFlagProduct` join `flagOwner` so control-plane never needs the whole auth barrel
// (`auth-public` still re-exports all three unchanged: every existing import path keeps working).
export { flagOwner, flagConsoleOf, ownsFlagProduct } from './internal-roles';
export type { FlagConsole } from './internal-roles';
