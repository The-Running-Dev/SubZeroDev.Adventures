/**
 * Moves a member from one sign-in identity to another (issue #120): the one `identities` row
 * at `(fromProvider, fromSubject)` becomes `(toProvider, toSubject)`, and every session of its
 * player ends. The player itself -- id, role, display name, achievements, badges, posts -- is
 * untouched, so signing in with the new identity reaches the same member.
 *
 * Without it, changing issuers strands a member: `upgradeViaIdentity` (`principal.ts`) links a
 * pair it has never seen to whatever guest the browser holds. This knows nothing about which
 * provider either pair comes from, the same as the rest of the identity seam.
 *
 * Sessions end because they were minted for the old identity. After a rebind the only way back
 * in is the new one, which is what a cutover means.
 */
import type { Pool } from "pg";

export interface IdentityPair {
  readonly provider: string;
  readonly subject: string;
}

export interface RebindResult {
  readonly playerId: string;
  /** Sessions ended -- or, without `apply`, that would have been. */
  readonly sessions: number;
  readonly applied: boolean;
}

/** A refusal the operator can act on. Nothing was changed when this is thrown. */
export class RebindRefused extends Error {}

function label({ provider, subject }: IdentityPair): string {
  return `${provider}:${subject}`;
}

export async function rebindIdentity(
  pool: Pool,
  from: IdentityPair,
  to: IdentityPair,
  { apply }: { apply: boolean },
): Promise<RebindResult> {
  if (from.provider === to.provider && from.subject === to.subject) {
    throw new RebindRefused(
      `the old and new identities are the same (${label(from)})`,
    );
  }

  const client = await pool.connect();
  try {
    await client.query("begin");
    const found = await client.query<{ player_id: string }>(
      `select player_id from identities where provider = $1 and subject = $2 for update`,
      [from.provider, from.subject],
    );
    const playerId = found.rows[0]?.player_id;
    if (!playerId) {
      throw new RebindRefused(`no identity is linked to ${label(from)}`);
    }
    const taken = await client.query(
      `select 1 from identities where provider = $1 and subject = $2`,
      [to.provider, to.subject],
    );
    if (taken.rows.length > 0) {
      throw new RebindRefused(
        `${label(to)} is already linked to a player -- a rebind never merges two players`,
      );
    }

    let sessions: number;
    if (apply) {
      await client.query(
        `update identities set provider = $3, subject = $4 where provider = $1 and subject = $2`,
        [from.provider, from.subject, to.provider, to.subject],
      );
      const ended = await client.query(
        `delete from auth_sessions where player_id = $1`,
        [playerId],
      );
      sessions = ended.rowCount ?? 0;
      await client.query("commit");
    } else {
      const counted = await client.query<{ count: string }>(
        `select count(*) from auth_sessions where player_id = $1`,
        [playerId],
      );
      sessions = Number(counted.rows[0]?.count ?? 0);
      await client.query("rollback");
    }
    return { playerId, sessions, applied: apply };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
