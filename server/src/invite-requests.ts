import { isIP, type BlockList } from "node:net";
import type { FastifyRequest } from "fastify";
import type { Pool } from "pg";
import type { PlatformInvites } from "./invites/platform.js";
import type { Mailer } from "./mail/mailer.js";
import type { Principal } from "./principal.js";
import { findPlayerByIdentity, isAdmin } from "./roles.js";

export interface InviteAlertTargets {
  /** Needs `mailer`. */
  readonly email?: string;
  readonly discordWebhook?: string;
}

export interface InviteRequestsConfig {
  readonly provider: string;
  readonly subject: string;
  readonly intakeEnabled: boolean;
  readonly trustedProxy?: BlockList;
  /** Sends the confirmation link. Intake stays off without one (`app.ts`). */
  readonly mailer?: Mailer;
  /** Where the owner hears that confirmed requests are waiting (`invites/alerts.ts`). */
  readonly notify?: InviteAlertTargets;
  /** Platform's invitation service, which Approve calls. Approve answers 503 without it. */
  readonly platform?: PlatformInvites;
}

/** How long a confirmation link works. An unconfirmed request is deleted after it. */
export const CONFIRMATION_HOURS = 24;

/** `::ffff:192.0.2.1` and `192.0.2.1` are one caller. */
function unmapped(address: string): string {
  const match = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return match ? match[1]! : address;
}

export function inviteClientAddress(
  request: FastifyRequest,
  trustedProxy: BlockList | undefined,
): string {
  const peer = unmapped(request.ip);
  const family = isIP(peer);
  if (
    !trustedProxy ||
    !family ||
    !trustedProxy.check(peer, family === 4 ? "ipv4" : "ipv6")
  )
    return peer;

  // Platform's edge passes a trusted proxy's X-Forwarded-For through unchanged and
  // appends nothing of its own (Platform workloads/game-edge HeaderPolicy.cs, `Forwarding`),
  // so the last entry is the visitor address Cloudflare appended. The edge's own caller
  // budget reads the same entry (`ClientAddress`). Earlier entries can come from the browser.
  const header = request.headers["x-forwarded-for"];
  const chain = Array.isArray(header) ? header.join(",") : header;
  const forwarded = chain?.split(",").at(-1)?.trim();
  return forwarded && isIP(forwarded) ? unmapped(forwarded) : peer;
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
    `delete from invite_requests
     where updated_at <= now() - interval '30 days'
        or (status = 'unconfirmed' and confirm_expires_at <= now())`,
  );
  await pool.query(
    `delete from invite_request_intake where window_start < date_trunc('hour', now())`,
  );
}
