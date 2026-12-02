/**
 * The status each store error code answers with, shared by both surfaces over the store:
 * the REST routes (`routes/session.ts`) and the contract wire (`routes/contract-surface.ts`).
 * The contract wire consults the published contract's own `statusMapping` first and falls
 * back to this table only for codes the contract does not name -- this server's content
 * gate and ownership refusals, which no other contract implementation has.
 */
export const ERROR_STATUS: Record<string, number> = {
  unknown_session: 404,
  unknown_save: 404,
  unknown_campaign: 404,
  storage_failure: 503,
  invalid_state: 409,
  unknown_kind: 409,
  save_requires_migration: 409,
  migration_failed: 409,
  concurrent_modification: 409,
  invalid_fork_point: 409,
  forbidden: 403,
  campaign_access_revoked: 403,
  campaign_version_unsupported: 409,
  campaign_version_unavailable: 409,
  campaign_deleted: 410,
};

export function statusFor(code: string): number {
  return ERROR_STATUS[code] ?? 400;
}
