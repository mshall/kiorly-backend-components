// Pure read-side façade of the flag service for modules that only inject `FlagsService` (comms, content-i18n).
// Keeps the whole `control-plane-public` barrel (and with it the signed-snapshot consumer behind `SnapshotFlagsModule`) out of the `comms-core` entry closure (AH-D1 stage 1 boundary; same pattern as `auth/flag-owner-public`).
// `control-plane-public` still re-exports `FlagsService` unchanged: every existing import path keeps working.
export { FlagsService } from './flags.service';
