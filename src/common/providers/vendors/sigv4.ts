import { providers } from '@kiorly/engines';

const sigv4 = providers.sigv4;
export type SigV4Input = import('@kiorly/engines').providers.sigv4.SigV4Input;
export const signV4 = sigv4.signV4;
export const awsRegionFromHost = sigv4.awsRegionFromHost;
