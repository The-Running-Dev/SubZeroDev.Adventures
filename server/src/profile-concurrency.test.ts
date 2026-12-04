/**
 * Profile writes from two independent host instances over one Postgres database (#133,
 * GameEngine plan 55 D06).
 *
 * The engine's `ProfileStore` port is a load and save of a whole profile, and the store's
 * per-profile lock is process-local. Two Adventures instances therefore can both load the
 * same profile, each add its own unlock, and each save. `profile-store.ts` merges instead of
 * replacing, because it writes one insert-only row per achievement. These tests force that
 * schedule. Both instances load and then block before they write, and only then may either
 * commit.
 *
 * The barrier is Postgres itself. `save` takes the campaign's shared advisory lock before it
 * writes (the deletion fence, plan 54 D3 §5.2). A test connection holding the exclusive lock
 * on that key stops both writes after both loads. Waiting until two requests queue on it
 * shows that both instances reached their write. The lock is shared, so opening the barrier
 * releases both writes together; a separate test saves the two stale profiles one after the
 * other, the order in which a replacing store would lose the first unlock.
 */
import { randomUUID } from "node:crypto";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { Pool, type PoolClient } from "pg";
import type { PortableCampaign } from "@the-running-dev/game-engine";
import type { CampaignSource } from "./campaigns/source.js";
import { createServerDemo, type ServerDemo } from "./composition.js";
import { createPostgresProfileStore } from "./profile-store.js";
import { campaignLockKey } from "./content/deletion.js";
import { createAdmitted, resetContentEpochs } from "./content/reset.js";

const databaseUrl = process.env.DATABASE_URL;
const describeIfDb = databaseUrl ? describe : describe.skip;

const CAMPAIGN = "profile-race";

/** One choice, two endings, and an achievement for reaching each. */
function raceCampaign(): PortableCampaign {
  const id = CAMPAIGN;
  const reached = (node: string) => ({
    id: `reached-${node}`,
    nameKey: `${id}.ach.${node}.name`,
    descriptionKey: `${id}.ach.${node}.description`,
    condition: {
      field: `visited.${node}`,
      operator: "greater_or_equal",
      value: 1,
    },
    hidden: false,
  });
  const ending = (node: string) => ({
    id: node,
    kind: "ending",
    textKey: `${id}.${node}.text`,
    endingId: node,
  });
  return {
    formatVersion: 2,
    catalog: {
      title: id,
      description: "d",
      duration: "1 min",
      contentNotice: "none",
      featured: false,
    },
    campaign: {
      id,
      kindId: "story-graph",
      version: "1.0.0",
      titleKey: `${id}.title`,
      content: {
        descriptionKey: `${id}.description`,
        variables: {},
        nodes: {
          start: {
            id: "start",
            kind: "choice",
            textKey: `${id}.start.text`,
            choices: [
              { id: "left", labelKey: `${id}.start.left`, goto: "left" },
              { id: "right", labelKey: `${id}.start.right`, goto: "right" },
            ],
          },
          left: ending("left"),
          right: ending("right"),
        },
        startNodeId: "start",
        achievements: [reached("left"), reached("right")],
      },
    },
    strings: {
      [`${id}.title`]: id,
      [`${id}.description`]: "d",
      [`${id}.start.text`]: "Pick a side.",
      [`${id}.start.left`]: "Left",
      [`${id}.start.right`]: "Right",
      [`${id}.left.text`]: "You went left.",
      [`${id}.right.text`]: "You went right.",
      [`${id}.ach.left.name`]: "Left",
      [`${id}.ach.left.description`]: "Went left.",
      [`${id}.ach.right.name`]: "Right",
      [`${id}.ach.right.description`]: "Went right.",
    },
  } as unknown as PortableCampaign;
}

const source: CampaignSource = {
  load: async () => ({ campaigns: [raceCampaign()], extensions: [] }),
};

describeIfDb("profile writes across two host instances (#133)", () => {
  // Each instance gets its own pool, as two processes would. `admin` is the test's own.
  let admin: Pool;
  let poolA: Pool;
  let poolB: Pool;
  let player: string;
  let barrier: PoolClient | undefined;

  beforeAll(() => {
    admin = new Pool({ connectionString: databaseUrl });
    poolA = new Pool({ connectionString: databaseUrl });
    poolB = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await Promise.all([admin.end(), poolA.end(), poolB.end()]);
  });

  beforeEach(async () => {
    await admin.query(
      "truncate badges, achievements, auth_sessions, saves, sessions, players restart identity cascade",
    );
    await resetContentEpochs(admin);
    player = randomUUID();
    await admin.query(
      "insert into players (player_id, kind) values ($1, 'guest')",
      [player],
    );
  });

  afterEach(async () => {
    if (barrier) {
      await barrier.query("select pg_advisory_unlock_all()");
      barrier.release();
      barrier = undefined;
    }
    await admin.query(
      "drop trigger if exists refuse_achievements on achievements",
    );
    await admin.query("drop function if exists refuse_achievement_insert()");
  });

  /** Two hosts, each with its own engine, session cache, profile lock and pool. */
  async function twoHosts(): Promise<[ServerDemo, ServerDemo]> {
    const a = await createServerDemo(poolA, source);
    const b = await createServerDemo(poolB, source);
    return [a, b];
  }

  async function start(host: ServerDemo): Promise<string> {
    const { sessionId } = await createAdmitted(
      host,
      { campaignId: CAMPAIGN, audience: "player", profileId: player },
      player,
    );
    return sessionId;
  }

  /** Holds the campaign's exclusive advisory lock, so every profile write queues behind it. */
  async function closeBarrier(): Promise<void> {
    barrier = await admin.connect();
    await barrier.query("select pg_advisory_lock(hashtextextended($1, 0))", [
      campaignLockKey(CAMPAIGN),
    ]);
  }

  /** Resolves once `count` other sessions are waiting on an advisory lock. */
  async function waitForWriters(count: number): Promise<void> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows } = await admin.query<{ n: number }>(
        `select count(*)::int as n from pg_locks
          where locktype = 'advisory' and not granted`,
      );
      if (rows[0]!.n >= count) return;
      if (Date.now() > deadline)
        throw new Error(
          `only ${rows[0]!.n} of ${count} profile writes reached the barrier`,
        );
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async function openBarrier(): Promise<void> {
    await barrier!.query("select pg_advisory_unlock(hashtextextended($1, 0))", [
      campaignLockKey(CAMPAIGN),
    ]);
    barrier!.release();
    barrier = undefined;
  }

  async function stored(): Promise<string[]> {
    const { rows } = await admin.query<{ achievement_id: string }>(
      `select achievement_id from achievements
        where player_id = $1 and campaign_id = $2
        order by achievement_id`,
      [player, CAMPAIGN],
    );
    return rows.map((row) => row.achievement_id);
  }

  /** A read through a store no instance has touched, on a pool of its own. */
  async function freshRead(): Promise<string[]> {
    const pool = new Pool({ connectionString: databaseUrl });
    try {
      const { profile } = await createPostgresProfileStore(pool).load(player);
      return profile.achievements
        .filter((a) => a.campaignId === CAMPAIGN)
        .map((a) => a.achievementId)
        .sort();
    } finally {
      await pool.end();
    }
  }

  it("keeps both instances' unlocks when each saved a profile loaded before the other wrote", async () => {
    const [a, b] = await twoHosts();
    const [sessionA, sessionB] = [await start(a), await start(b)];

    await closeBarrier();
    const left = a.store.submitAction(sessionA, "left");
    const right = b.store.submitAction(sessionB, "right");
    await waitForWriters(2);
    // Both instances have loaded the profile and are inside `save`. Neither has committed, so
    // each loaded a profile without the other's unlock.
    expect(await stored()).toEqual([]);
    await openBarrier();

    const [leftResult, rightResult] = await Promise.all([left, right]);
    expect(leftResult.ok).toBe(true);
    expect(rightResult.ok).toBe(true);
    for (const result of [leftResult, rightResult])
      expect(result.warnings.map((w) => w.code)).not.toContain(
        "profile_write_failed",
      );

    expect(await stored()).toEqual(["reached-left", "reached-right"]);
    expect(await freshRead()).toEqual(["reached-left", "reached-right"]);
  });

  it("records one row when both instances unlock the same achievement at once", async () => {
    const [a, b] = await twoHosts();
    const [sessionA, sessionB] = [await start(a), await start(b)];

    await closeBarrier();
    const first = a.store.submitAction(sessionA, "left");
    const second = b.store.submitAction(sessionB, "left");
    await waitForWriters(2);
    await openBarrier();

    for (const result of await Promise.all([first, second])) {
      expect(result.ok).toBe(true);
      expect(result.warnings.map((w) => w.code)).not.toContain(
        "profile_write_failed",
      );
    }
    expect(await stored()).toEqual(["reached-left"]);
    expect(await freshRead()).toEqual(["reached-left"]);
  });

  it("keeps an unlock that a stale whole-profile save from the other instance never saw", async () => {
    // The engine writes a profile by load-modify-save. This is the lost-update order: both
    // instances load the empty profile, then save one after the other. The barrier test above
    // releases both saves together, so it cannot tell a merge from a replace; this one can.
    const [storeA, storeB] = [
      createPostgresProfileStore(poolA),
      createPostgresProfileStore(poolB),
    ];
    const [{ profile: seenByA }, { profile: seenByB }] = [
      await storeA.load(player),
      await storeB.load(player),
    ];
    const unlock = (profile: typeof seenByA, achievementId: string) => ({
      ...profile,
      achievements: [
        ...profile.achievements,
        { campaignId: CAMPAIGN, achievementId },
      ],
    });
    expect(await storeA.save(unlock(seenByA, "reached-left"))).toEqual({
      ok: true,
      warnings: [],
    });
    expect(await storeB.save(unlock(seenByB, "reached-right"))).toEqual({
      ok: true,
      warnings: [],
    });
    expect(await stored()).toEqual(["reached-left", "reached-right"]);
  });

  it("treats a repeated save of the same profile as a no-op", async () => {
    const store = createPostgresProfileStore(poolA);
    const profile = {
      formatVersion: 3 as const,
      profileId: player,
      achievements: [{ campaignId: CAMPAIGN, achievementId: "reached-left" }],
      terminals: [],
      kindData: [],
    };
    // A retry after a lost reply, and a retry from another instance with a stale copy.
    for (const save of [store, createPostgresProfileStore(poolB), store])
      expect(await save.save(profile)).toEqual({ ok: true, warnings: [] });
    expect(await stored()).toEqual(["reached-left"]);
  });

  it("persists achievements only; terminals and kind data are not stored", async () => {
    const store = createPostgresProfileStore(poolA);
    await store.save({
      formatVersion: 3,
      profileId: player,
      achievements: [{ campaignId: CAMPAIGN, achievementId: "reached-left" }],
      terminals: [{ campaignId: CAMPAIGN, terminalId: "left" }],
      kindData: [{ kindId: "story-graph", dataVersion: 1, data: { n: 1 } }],
    });
    const { profile } = await createPostgresProfileStore(poolB).load(player);
    expect(profile.achievements).toEqual([
      { campaignId: CAMPAIGN, achievementId: "reached-left" },
    ]);
    expect(profile.terminals).toEqual([]);
    expect(profile.kindData).toEqual([]);
  });

  it("derives endings from each instance's own session rows, so both survive", async () => {
    const [a, b] = await twoHosts();
    const [sessionA, sessionB, sessionC] = [
      await start(a),
      await start(b),
      await start(b),
    ];

    const results = await Promise.all([
      a.store.submitAction(sessionA, "left"),
      b.store.submitAction(sessionB, "right"),
      b.store.submitAction(sessionC, "left"),
    ]);
    for (const result of results) expect(result.ok).toBe(true);

    // The same aggregation `/api/progress` uses for `endings.discovered`.
    const { rows } = await admin.query<{ ending_ids: string[] }>(
      `select array_agg(distinct ending_id order by ending_id)
                filter (where ending_id is not null) as ending_ids
         from sessions where profile_id = $1 and campaign_id = $2`,
      [player, CAMPAIGN],
    );
    const endings = rows[0]!.ending_ids;
    // `left` was reached twice, from two sessions on two instances, and counts once.
    expect(endings).toEqual(["left", "right"]);
  });

  it("reports a failed profile write and keeps the action that preceded it", async () => {
    const [a, b] = await twoHosts();
    const sessionId = await start(a);
    const before = await admin.query<{ revision: number }>(
      "select revision from sessions where session_id = $1",
      [sessionId],
    );

    // Every achievement insert now fails inside `save`'s transaction.
    await admin.query(`
      create function refuse_achievement_insert() returns trigger language plpgsql as $$
      begin raise exception 'achievement writes refused by #133 test'; end $$`);
    await admin.query(`
      create trigger refuse_achievements before insert on achievements
      for each row execute function refuse_achievement_insert()`);

    const result = await a.store.submitAction(sessionId, "left");
    expect(result.ok).toBe(true);
    expect(result.warnings).toContainEqual(
      expect.objectContaining({ code: "profile_write_failed", path: player }),
    );
    expect(await stored()).toEqual([]);

    // The transition committed: the session row moved on, and another instance with a cold
    // cache sees the ended game.
    const after = await admin.query<{
      revision: number;
      status: string;
      ending_id: string | null;
    }>(
      "select revision, status, ending_id from sessions where session_id = $1",
      [sessionId],
    );
    expect(after.rows[0]).toEqual({
      revision: before.rows[0]!.revision + 1,
      status: "ended",
      ending_id: "left",
    });
    expect((await b.store.getView(sessionId)).status).toBe("ended");
  });
});
