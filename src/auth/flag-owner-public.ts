// Public façade for the pure flag-ownership table (D-34 flag governance).
// Keeps module-boundary imports out of auth internals without pulling the Nest auth module.
export { flagOwner } from './internal-roles';
