/** Pure façade of the Kiorly Pay control-plane document (WS2): the growth-config engine validates and defaults kind PAY_CONTROL_PLANE through it. No services, no I/O. */
export { validateControlPlane } from './orchestration/control-plane';
export { EMPTY_CONTROL_PLANE, type PayControlPlaneDoc } from './orchestration/types';
export const PAY_CONTROL_PLANE_KIND = 'PAY_CONTROL_PLANE';
export * from './orchestration/pay-control-plane-snapshot';
