import { badRequest } from '../common/errors';
import { payloadDigest } from './idp-payload-digest';
import type { IdpProviderLifecycleState } from './idp-provider-lifecycle';
import type { PassportIdpConfigRow, PassportIdpControlPlaneClient } from './passport-idp-control-plane.client';
import { PassportIdpControlPlaneError } from './passport-idp-control-plane.client';

export type LifecycleTransitionBody = {
  id?: string;
  to?: string;
  note?: string;
  /** Reference to Passport IDPAPR-* — not a trust-claim field. */
  approvalId?: string;
};

function activationPayload(configId: string, configDigest: string): Record<string, string> {
  return { action: 'activate', configId, configDigest };
}

async function findConfig(client: PassportIdpControlPlaneClient, bearer: string, id: string): Promise<PassportIdpConfigRow> {
  const configs = await client.listConfigs(bearer);
  const row = configs.find((c) => c.id === id);
  if (!row) throw badRequest('IDP_LIFECYCLE_NOT_FOUND', `Unknown lifecycle id ${id}`);
  return row;
}

/**
 * Apply a governed IDP-07 transition by calling Passport control-plane APIs.
 * Maker/checker/actor are never taken from the request body.
 */
export async function applyPassportLifecycleTransition(
  client: PassportIdpControlPlaneClient,
  bearer: string,
  from: IdpProviderLifecycleState,
  to: IdpProviderLifecycleState,
  body: LifecycleTransitionBody,
): Promise<{ passport: Record<string, unknown>; approvalId?: string }> {
  const id = String(body.id ?? '').trim();
  const row = await findConfig(client, bearer, id);

  try {
    if (to === 'PENDING_VALIDATION') {
      return { passport: { noop: true, reason: 'Passport has no PENDING_VALIDATION; re-read lifecycle from Passport' } };
    }
    if (to === 'VALIDATED') {
      return { passport: await client.validateConfig(bearer, id) };
    }
    if (to === 'PENDING_APPROVAL') {
      const digest = row.configDigest;
      if (!digest) throw badRequest('IDP_CONFIG_DIGEST_MISSING', 'Passport config has no configDigest');
      const approval = await client.requestApproval(bearer, {
        kind: 'config_activation',
        subjectRef: `config:${id}`,
        payload: activationPayload(id, digest),
      });
      return { passport: approval, approvalId: String(approval.id ?? '') || undefined };
    }
    if (to === 'APPROVED') {
      const approvalId = String(body.approvalId ?? '').trim();
      if (!approvalId) throw badRequest('IDP_APPROVAL_ID_REQUIRED', 'approvalId (IDPAPR-*) is required to approve');
      const digest = payloadDigest(activationPayload(id, row.configDigest));
      return { passport: await client.approve(bearer, approvalId, digest) };
    }
    if (to === 'ACTIVE') {
      const approvalId = String(body.approvalId ?? '').trim();
      if (!approvalId) throw badRequest('IDP_APPROVAL_ID_REQUIRED', 'approvalId (IDPAPR-*) is required to activate');
      return { passport: await client.activateConfig(bearer, id, approvalId) };
    }
    if (from === 'VALIDATED' && to === 'DRAFT') {
      throw badRequest('IDP_USE_PASSPORT_DRAFT_EDIT', 'Revise drafts in Passport via PATCH …/configs/{id}/draft');
    }
    throw badRequest('IDP_TRANSITION_NOT_WIRED', `Transition ${from} -> ${to} is not mapped to Passport in this wave`);
  } catch (e) {
    if (e instanceof PassportIdpControlPlaneError) {
      throw badRequest(e.code, e.message, { status: e.status, ...e.detail });
    }
    throw e;
  }
}