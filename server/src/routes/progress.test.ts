/**
 * Ending progress across a version that removes an ending (issue #150). A player who reached
 * an ending on v1 that v2 dropped must never read more endings found than v2 has, and must
 * not earn `completionist` for a set v2 no longer matches. Sessions are seeded directly, as
 * `badges.test.ts` does: what is under test is the counting over stored rows, not gameplay.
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
import { Pool } from "pg";
import type { FastifyInstance } from "fastify";
import type { PortableCampaign } from "@the-running-dev/game-engine";
import { buildApp } from "../app.js";
import { evaluateBadges } from "../badges.js";
import { createServerDemoFromCurrent } from "../composition.js";
import { resetContentEpochs } from "../content/reset.js";

const databaseUrl = process.env.DATABASE_URL;
const describeIfDb = databaseUrl ? describe : describe.skip;
const REFRESH_SECRET = "progress-test-refresh-secret-0123456789";

/** A story-graph campaign whose start node leads to one ending node per id. */
function campaignWithEndings(
  version: string,
  endingIds: readonly string[],
): PortableCampaign {
  const nodes: Record<string, unknown> = {
    start: {
      id: "start",
      kind: "choice",
      textKey: "e.start.text",
      choices: endingIds.map((ending) => ({
        id: `to-${ending}`,
        labelKey: `e.start.${ending}`,
        goto: `end-${ending}`,
      })),
    },
  };
  const strings: Record<string, string> = {
    "e.title": "Endings",
    "e.description": "d",
    "e.start.text": "Pick one.",
  };
  for (const ending of endingIds) {
    nodes[`end-${ending}`] = {
      id: `end-${ending}`,
      kind: "ending",
      textKey: `e.end.${ending}`,
      endingId: ending,
    };
    strings[`e.start.${ending}`] = `Go to ${ending}`;
    strings[`e.end.${ending}`] = `Ending ${ending}.`;
  }
  return {
    formatVersion: 2,
    catalog: {
      title: "Endings",
      description: "d",
      duration: "5 min",
      contentNotice: "none",
      featured: false,
    },
    campaign: {
      id: "e",
      kindId: "story-graph",
      version,
      titleKey: "e.title",
      content: {
        descriptionKey: "e.description",
        variables: {},
        nodes,
        startNodeId: "start",
        achievements: [],
      },
    },
    strings,
  } as unknown as PortableCampaign;
}

const v1 = campaignWithEndings("1.0.0", ["a", "b", "c"]);
const v2 = campaignWithEndings("2.0.0", ["a", "b"]);

describeIfDb("ending progress across a version that removes an ending", () => {
  let pool: Pool;
  let app: FastifyInstance;
  let published: PortableCampaign;

  beforeAll(() => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await pool.end();
  });

  afterEach(async () => {
    await app?.close();
  });

  beforeEach(async () => {
    await pool.query(
      "truncate badges, achievements, identities, auth_sessions, saves, sessions, players restart identity cascade",
    );
    await resetContentEpochs(pool);
    published = v1;
    app = await buildApp(pool, {
      siteUrl: "http://localhost:5173",
      apiUrl: "http://localhost:8787",
      campaignSource: {
        load: async () => ({ campaigns: [published], extensions: [] }),
      },
      contentRefreshSecret: REFRESH_SECRET,
    });
  });

  /** A guest whose sessions on v1 reached `endingIds`, after v2 has been published. */
  async function playerWhoReached(
    endingIds: readonly string[],
  ): Promise<{ cookie: string; playerId: string }> {
    const created = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { campaignId: "e" },
    });
    expect(created.statusCode, created.body).toBe(200);
    const raw = created.headers["set-cookie"];
    const cookie = String(Array.isArray(raw) ? raw[0] : raw).split(";")[0]!;
    const me = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie },
    });
    const { playerId } = me.json() as { playerId: string };
    for (const endingId of endingIds) {
      await pool.query(
        `insert into sessions
           (session_id, blob, audience, attempt_counter, replay_compatible, profile_id,
            created_at, updated_at, campaign_id, status, ending_id, step_count)
         values ($1, '{"kindId":"story-graph","campaignVersion":"1.0.0"}', 'player', 1, true, $2,
                 now(), now(), 'e', 'ended', $3, 1)`,
        [randomUUID(), playerId, endingId],
      );
    }
    return { cookie, playerId };
  }

  async function publishV2(): Promise<void> {
    published = v2;
    const refreshed = await app.inject({
      method: "POST",
      url: "/api/content/refresh",
      headers: { authorization: `Bearer ${REFRESH_SECRET}` },
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
  }

  it("counts found against the current version and keeps every reached id", async () => {
    const { cookie } = await playerWhoReached(["a", "c"]);
    await publishV2();

    const response = await app.inject({
      method: "GET",
      url: "/api/progress",
      headers: { cookie },
    });
    expect(response.statusCode, response.body).toBe(200);
    const [entry] = (
      response.json() as {
        progress: {
          campaignId: string;
          endings: { discovered: string[]; found: number; total: number };
        }[];
      }
    ).progress;
    expect(entry!.campaignId).toBe("e");
    expect([...entry!.endings.discovered].sort()).toEqual(["a", "c"]);
    expect(entry!.endings).toMatchObject({ found: 1, total: 2 });
  });

  it("awards completionist only for every ending the current version has", async () => {
    const short = await playerWhoReached(["a", "c"]);
    const complete = await playerWhoReached(["a", "b"]);
    await publishV2();
    const demo = await createServerDemoFromCurrent(pool);

    const shortBadges = await evaluateBadges(pool, demo, short.playerId);
    expect(shortBadges.map((b) => b.badgeId)).not.toContain("completionist");
    const completeBadges = await evaluateBadges(pool, demo, complete.playerId);
    expect(completeBadges.map((b) => b.badgeId)).toContain("completionist");
  });
});
