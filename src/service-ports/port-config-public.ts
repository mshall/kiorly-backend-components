/**
 * Leaf facade for the port configuration helpers. Modules that ServicePortsModule itself imports (patient, pay, engagement, outbox) must read port config through THIS file:
 * service-ports-public exports ServicePortsModule first, so importing it from one of those modules is an import cycle (the module array then holds `undefined`).
 */
export { isPortRemote } from './port-config';
