/**
 * `rebindIdentity` (issue #120) against a real database: the one identity row moves, the
 * player's sessions end, nothing else changes, and every refusal leaves the database as it was.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { RebindRefused, rebindIdentity } from "./rebind-identity.js";

const databaseUrl = process.env.DATABASE_URL;
const describeIfDb = databaseUrl ? describe : describe.skip;

const OLD = { provider: "old-issuer", subject: "old-subject" };
const NEW = { provider: "new-issuer", subject: "new-subject" };

describeIfDb("rebindIdentity", () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query(
      "truncate badges, achievements, identities, auth_sessions, saves, sessions, players restart identity cascade",
    );
  });

  async function member(
    identity: { provider: string; subject: string },
    sessions: number,
  ): Promise<string> {
    const playerId = randomUUID();
    await pool.query(
      `insert into players (player_id, kind) values ($1, 'member')`,
      [playerId],
    );
    await pool.query(
      `insert into identities (provider, subject, player_id) values ($1, $2, $3)`,
      [identity.provider, identity.subject, playerId],
    );
    for (let i = 0; i < sessions; i++) {
      await pool.query(
        `insert into auth_sessions (token_hash, player_id, expires_at) values ($1, $2, now() + interval '1 day')`,
        [randomUUID(), playerId],
      );
    }
    await pool.query(
      `insert into achievements (player_id, campaign_id, achievement_id) values ($1, 'campaign', 'first-steps')`,
      [playerId],
    );
    return playerId;
  }

  async function snapshot(): Promise<unknown> {
    const identities = await pool.query(
      `select provider, subject, player_id from identities order by provider, subject`,
    );
    const sessions = await pool.query(
      `select token_hash, player_id from auth_sessions order by token_hash`,
    );
    const players = await pool.query(
      `select player_id, kind, role from players order by player_id`,
    );
    const achievements = await pool.query(
      `select player_id, campaign_id, achievement_id from achievements order by player_id`,
    );
    return {
      identities: identities.rows,
      sessions: sessions.rows,
      players: players.rows,
      achievements: achievements.rows,
    };
  }

  it("moves the identity and ends only that player's sessions", async () => {
    const playerId = await member(OLD, 3);
    const bystander = await member(
      { provider: "old-issuer", subject: "someone-else" },
      2,
    );
    const before = (await snapshot()) as {
      players: unknown;
      achievements: unknown;
    };

    const result = await rebindIdentity(pool, OLD, NEW, { apply: true });

    expect(result).toEqual({ playerId, sessions: 3, applied: true });
    const identities = await pool.query(
      `select provider, subject from identities where player_id = $1`,
      [playerId],
    );
    expect(identities.rows).toEqual([NEW]);
    const left = await pool.query(
      `select player_id from auth_sessions order by player_id`,
    );
    expect(left.rows).toEqual([
      { player_id: bystander },
      { player_id: bystander },
    ]);
    const after = (await snapshot()) as {
      players: unknown;
      achievements: unknown;
    };
    expect(after.players).toEqual(before.players);
    expect(after.achievements).toEqual(before.achievements);
  });

  it("changes nothing on a dry run and reports what it would do", async () => {
    const playerId = await member(OLD, 3);
    const before = await snapshot();

    const result = await rebindIdentity(pool, OLD, NEW, { apply: false });

    expect(result).toEqual({ playerId, sessions: 3, applied: false });
    expect(await snapshot()).toEqual(before);
  });

  it("refuses when no identity is linked to the old pair", async () => {
    await member({ provider: "old-issuer", subject: "someone-else" }, 1);
    const before = await snapshot();

    await expect(
      rebindIdentity(pool, OLD, NEW, { apply: true }),
    ).rejects.toBeInstanceOf(RebindRefused);
    expect(await snapshot()).toEqual(before);
  });

  it("refuses when the new pair is already linked, rather than merging two players", async () => {
    await member(OLD, 1);
    await member(NEW, 1);
    const before = await snapshot();

    await expect(
      rebindIdentity(pool, OLD, NEW, { apply: true }),
    ).rejects.toBeInstanceOf(RebindRefused);
    expect(await snapshot()).toEqual(before);
  });

  it("refuses when the old and new pairs are the same", async () => {
    await member(OLD, 1);
    const before = await snapshot();

    await expect(
      rebindIdentity(pool, OLD, OLD, { apply: true }),
    ).rejects.toBeInstanceOf(RebindRefused);
    expect(await snapshot()).toEqual(before);
  });
});
