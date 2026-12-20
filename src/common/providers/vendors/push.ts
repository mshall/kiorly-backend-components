import { providers } from '@kiorly/engines';
import { nodeHttp2 } from './apns';

const pushSender = providers.pushSender;
export type PushMessage = import('@kiorly/engines').providers.pushSender.PushMessage;
export type PushOutcome = import('@kiorly/engines').providers.pushSender.PushOutcome;
export type PushConfig = import('@kiorly/engines').providers.pushSender.PushConfig;
export type FetchFn = import('@kiorly/engines').providers.pushSender.FetchFn;
export type ServiceAccount = import('@kiorly/engines').providers.pushSender.ServiceAccount;
export const PUSH_DATA_KEYS = pushSender.PUSH_DATA_KEYS;
export const sanitizePushData = pushSender.sanitizePushData;
export const buildDeepLink = pushSender.buildDeepLink;
export const isSilent = pushSender.isSilent;
export const isExpoToken = pushSender.isExpoToken;
export const parseServiceAccount = pushSender.parseServiceAccount;
export const pushProblems = pushSender.pushProblems;
export const pushConfigFromEnv = pushSender.pushConfigFromEnv;

/** Host defaults over the engine's PushSender: global fetch and the node:http2 client are injected here, never inside the engine. */
export class PushSender extends pushSender.PushSender {
  constructor(cfg: PushConfig, fetchImpl: FetchFn = fetch, now: () => number = Date.now) { super({ ...cfg, http2: cfg.http2 ?? nodeHttp2 }, fetchImpl, now); }
}
