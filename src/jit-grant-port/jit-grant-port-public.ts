/** Public facade of the jit-grant-owner read port (A0G-06 P1a contract + P1b runtime: local/remote readers, handlers, module). */
export {
  JIT_GRANT_PORT_NAME, JIT_GRANT_OP, JIT_GRANT_READER, JIT_GRANT_ERROR, MAX_JIT_READER_GRANTS,
  JIT_GRANT_ENVELOPE_MAX_TTL_MS, JIT_GRANT_ENVELOPE_DEFAULT_TTL_MS, JIT_GRANT_ENVELOPE_CLOCK_SKEW_MS,
  JitGrantContractError, canonicalJitScope, assertActiveJitGrantsQuery,
  type JitGrantScope, type CanonicalJitGrantScope, type ActiveJitGrantsQuery, type JitReaderGrant, type JitReaderGrantsMeta, type SignedJitGrantsResult, type JitGrantReader,
} from '../common/ports/jit-grant-port';
export { JitGrantPortError, jitGrantReqBodySha256, signJitGrantsResult, verifyJitGrantsResult, readJitGrantsFailClosed } from './jit-grant-envelope';
export { LocalJitGrantReader } from './local-jit-grant-reader';
export { RemoteJitGrantReader, JIT_GRANT_HTTP_TIMEOUT_MS } from './remote-jit-grant-reader';
export { JitGrantPortHandlers } from './jit-grant-port-handlers';
export { JitGrantPortModule, assertJitGrantPortConfig } from './jit-grant-port.module';
