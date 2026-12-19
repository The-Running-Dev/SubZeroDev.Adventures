import { isIP, type BlockList } from "node:net";
import type { FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { Principal } from "./principal.js";
import { findPlayerByIdentity, isAdmin } from "./roles.js";

export interface InviteRequestsConfig {
  readonly provider: string;
  readonly subject: string;
  readonly intakeEnabled: boolean;
  readonly trustedProxy?: BlockList;
}

export function inviteClientAddress(
  request: FastifyRequest,
  trustedProxy: BlockList | undefined,
): string {
  const peer = request.ip;
  const family = isIP(peer);
  if (
    !trustedProxy ||
    !family ||
    !trustedProxy.check(peer, family === 4 ? "ipv4" : "ipv6")
  )
    return peer;

  // Platform forwards the chain Cloudflare appended to. Its caller budget also
  // uses the last hop. Earlier entries can come from the browser.
  const header = request.headers["x-forwarded-for"];
  const chain = Array.isArray(header) ? header.join(",") : header;
  const forwarded = chain?.split(",").at(-1)?.trim();
  return forwarded && isIP(forwarded) ? forwarded : peer;
}

export async function canManageInviteRequests(
  pool: Pool,
  config: InviteRequestsConfig,
  principal: Principal,
): Promise<boolean> {
  if (principal.kind !== "member") return false;
  const ownerId = await findPlayerByIdentity(
    pool,
    config.provider,
    config.subject,
  );
  return (
    ownerId === principal.playerId && (await isAdmin(pool, principal.playerId))
  );
}

export async function sweepExpiredInviteRequests(pool: Pool): Promise<void> {
  await pool.query(
    `delete from invite_requests where updated_at <= now() - interval '30 days'`,
  );
  await pool.query(
    `delete from invite_request_intake where window_start < date_trunc('hour', now())`,
  );
}
