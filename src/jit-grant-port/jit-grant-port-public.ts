/** Public facade of the jit-grant-owner read port (A0G-06 P1a). INTERNAL until P1b: nothing consumes it yet. */
export {
  JIT_GRANT_PORT_NAME, JIT_GRANT_OP, JIT_GRANT_READER, JIT_GRANT_ERROR, MAX_JIT_READER_GRANTS,
  JIT_GRANT_ENVELOPE_MAX_TTL_MS, JIT_GRANT_ENVELOPE_DEFAULT_TTL_MS, JIT_GRANT_ENVELOPE_CLOCK_SKEW_MS,
  JitGrantContractError, canonicalJitScope, assertActiveJitGrantsQuery,
  type JitGrantScope, type CanonicalJitGrantScope, type ActiveJitGrantsQuery, type JitReaderGrant, type JitReaderGrantsMeta, type SignedJitGrantsResult, type JitGrantReader,
} from '../common/ports/jit-grant-port';
export { JitGrantPortError, jitGrantReqBodySha256, signJitGrantsResult, verifyJitGrantsResult, readJitGrantsFailClosed } from './jit-grant-envelope';
