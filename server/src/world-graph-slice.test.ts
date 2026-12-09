/**
 * D13's played slice: the engine's own `world-graph-mvp` campaign, hosted through this
 * server's Postgres session store. One session plays the campaign's bounded objective (hire a
 * cleaner, clean the litter before tick 10) from a fixed seed. The host restarts partway
 * through: the first pool and everything built on it is dropped, and a fresh pool boots from
 * what is current, the way `index.ts` does once anything has been published. The resumed
 * session finishes the objective, is captured, and the capture replays to the same per-entry
 * state digests (`compareCheckpoints`) and the same player projection.
 *
 * The campaign is the engine's, published unchanged through `toPortable`, so nothing here
 * restates world-graph rules. Skipped without `DATABASE_URL`, like every Postgres test.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import {
  WORLD_GRAPH_MVP_CAMPAIGN_ID,
  buildWorldGraphMvpCampaign,
  type ActionParams,
} from "@the-running-dev/game-engine";
import {
  buildReplayOutcome,
  compareCheckpoints,
  createReplayContext,
  runReplayFixture,
  toPortable,
} from "@the-running-dev/game-engine/authoring";
import type { CampaignSource } from "./campaigns/source.js";
import {
  createServerDemo,
  createServerDemoFromCurrent,
  type ServerDemo,
} from "./composition.js";
import { forgetContentRuntime } from "./content/runtime.js";
import { createAdmitted, resetContentEpochs } from "./content/reset.js";

const databaseUrl = process.env.DATABASE_URL;
const describeIfDb = databaseUrl ? describe : describe.skip;

const SEED = "d13-world-graph-slice";

/** The campaign's win path, split so the restart falls between two ticks of the run. */
const BEFORE_RESTART: readonly [string, ActionParams][] = [
  ["hire_staff", { definitionId: "cleaner" }],
  ["advance_ticks", { ticks: 5 }],
];
const AFTER_RESTART: readonly [string, ActionParams][] = [
  ["advance_ticks", { ticks: 5 }],
];

function worldGraphSource(): CampaignSource {
  const built = buildWorldGraphMvpCampaign();
  if (!built.ok || !built.value) throw new Error(JSON.stringify(built.errors));
  const portable = toPortable(built.value, {
    title: "World Graph MVP",
    description: "The engine's world-graph reference campaign.",
    duration: "5 minutes",
    contentNotice: "",
    featured: false,
    hidden: true,
  });
  return { load: async () => ({ campaigns: [portable], extensions: [] }) };
}

async function play(
  demo: ServerDemo,
  sessionId: string,
  steps: readonly [string, ActionParams][],
) {
  for (const [actionId, params] of steps) {
    const result = await demo.store.submitAction(sessionId, actionId, params);
    expect(result.ok, `${actionId}: ${JSON.stringify(result.errors)}`).toBe(
      true,
    );
  }
}

describeIfDb("world-graph-mvp hosted through Postgres (D13)", () => {
  const pools: Pool[] = [];

  function openPool(): Pool {
    const pool = new Pool({ connectionString: databaseUrl });
    pools.push(pool);
    return pool;
  }

  beforeAll(async () => {
    const pool = openPool();
    await pool.query(
      "truncate session_captures, content_sources, badges, achievements, identities, auth_sessions, saves, sessions, players restart identity cascade",
    );
    await resetContentEpochs(pool);
  });

  afterAll(async () => {
    for (const pool of pools) await pool.end();
  });

  it("plays the objective across a restart, then the capture replays to the same digests and view", async () => {
    // First process: publish the campaign, start from a fixed seed, play half the run.
    const first = openPool();
    const before = await createServerDemo(first, worldGraphSource());
    const { sessionId } = await createAdmitted(before, {
      campaignId: WORLD_GRAPH_MVP_CAMPAIGN_ID,
      seed: SEED,
      audience: "player",
    });
    await play(before, sessionId, BEFORE_RESTART);
    expect((await before.store.getView(sessionId)).status).toBe("active");

    // Restart: drop the process's pool and runtime; boot a new one from what is current.
    forgetContentRuntime(first);
    await first.end();
    pools.splice(pools.indexOf(first), 1);
    const after = await createServerDemoFromCurrent(openPool());

    await after.store.resumeSession(sessionId);
    await play(after, sessionId, AFTER_RESTART);
    const liveView = await after.store.getView(sessionId);
    expect(liveView.status).toBe("ended");

    const fixture = await after.store.captureSession(sessionId, "d13-slice");
    expect(fixture.config).toMatchObject({
      campaignId: WORLD_GRAPH_MVP_CAMPAIGN_ID,
      seed: SEED,
    });
    // Every entry carries its checkpoint, including the two committed before the restart:
    // the Postgres adapter stored them and returned them unchanged (20-contract §7.2).
    // `resumeSession` on an unchanged epoch commits no entry, so there is one per action.
    const entries = BEFORE_RESTART.length + AFTER_RESTART.length;
    expect(fixture.checkpoints?.map((c) => c.seq)).toEqual([0, 1, 2]);

    // Replay in a third, independent process.
    const replayHost = await createServerDemoFromCurrent(openPool());
    const ctx = () =>
      createReplayContext(replayHost.engine, replayHost.registry);
    const replayed = await buildReplayOutcome(ctx(), fixture);
    if (replayed.kind !== "outcome") throw new Error(replayed.reason);
    expect(replayed.outcome).toMatchObject({
      finalStatus: "ended",
      terminal: {
        resolution: "objectives_met",
        objectivesMet: ["clean-litter"],
      },
    });
    expect(
      (await runReplayFixture(ctx(), fixture, replayed.outcome)).kind,
    ).toBe("match");
    expect(await compareCheckpoints(ctx(), fixture)).toEqual({
      kind: "equal",
      compared: entries,
      skipped: 0,
    });

    // The same projection: the captured inputs, replayed through the engine, show the player
    // what the live session shows.
    const created = replayHost.engine.createGame(
      fixture.config,
      fixture.campaignVersion,
    );
    if (!created.ok || !created.value)
      throw new Error(JSON.stringify(created.errors));
    let state = created.value;
    for (const [actionId, params] of [...BEFORE_RESTART, ...AFTER_RESTART]) {
      const result = replayHost.engine.submitAction(state, actionId, params);
      if (!result.ok || !result.value)
        throw new Error(JSON.stringify(result.errors));
      state = result.value;
    }
    // A replay pins its own `gameId` (20-contract §7.4), so that one field is set aside.
    expect({ ...replayHost.engine.view(state, "player"), gameId: "" }).toEqual({
      ...liveView,
      gameId: "",
    });
  });
});
