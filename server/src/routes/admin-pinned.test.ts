/**
 * Sessions pinned to an old content epoch, as the admin status reports them (issue #151).
 * v1 is start -> mid -> end. v2 renames `mid` to `middle`, so a session standing on `mid`
 * cannot adopt it: the node it is on and a node it visited are gone. Without a node map the
 * engine pins the session on v1 and the status endpoint counts it; with `mid -> middle` the
 * campaign's own migration carries the session onto v2 and nothing is pinned.
 */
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
import { resetContentEpochs } from "../content/reset.js";

const databaseUrl = process.env.DATABASE_URL;
const describeIfDb = databaseUrl ? describe : describe.skip;
const REFRESH_SECRET = "admin-pinned-test-refresh-secret-0123456789";

/** start -> `middleId` -> end, at `version`, with an optional story-graph migration. */
function threeStep(
  version: string,
  middleId: string,
  migration?: { fromVersion: string; nodeMap: Record<string, string> },
): PortableCampaign {
  return {
    formatVersion: 2,
    catalog: {
      title: "Pinned",
      description: "d",
      duration: "5 min",
      contentNotice: "none",
      featured: false,
    },
    campaign: {
      id: "p",
      kindId: "story-graph",
      version,
      titleKey: "p.title",
      content: {
        descriptionKey: "p.description",
        variables: {},
        nodes: {
          start: {
            id: "start",
            kind: "choice",
            textKey: "p.start.text",
            choices: [{ id: "go", labelKey: "p.go", goto: middleId }],
          },
          [middleId]: {
            id: middleId,
            kind: "choice",
            textKey: "p.middle.text",
            choices: [{ id: "finish", labelKey: "p.finish", goto: "end" }],
          },
          end: {
            id: "end",
            kind: "ending",
            textKey: "p.end.text",
            endingId: "end",
          },
        },
        startNodeId: "start",
        achievements: [],
      },
      ...(migration ? { migration } : {}),
    },
    strings: {
      "p.title": "Pinned",
      "p.description": "d",
      "p.start.text": "At the start.",
      "p.go": "Go",
      "p.middle.text": "In the middle.",
      "p.finish": "Finish",
      "p.end.text": "The end.",
    },
  } as unknown as PortableCampaign;
}

const v1 = threeStep("1.0.0", "mid");
const v2Unmapped = threeStep("2.0.0", "middle");
const v2Mapped = threeStep("2.0.0", "middle", {
  fromVersion: "1.0.0",
  nodeMap: { mid: "middle" },
});

describeIfDb("admin status counts sessions pinned to an old epoch", () => {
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

  /** An admin, with a v1 session standing on `mid`. */
  async function adminOnMid(): Promise<{ cookie: string; sessionId: string }> {
    const created = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { campaignId: "p" },
    });
    expect(created.statusCode).toBe(200);
    const cookie = String(created.headers["set-cookie"]).split(";")[0]!;
    const { sessionId } = created.json() as { sessionId: string };
    const me = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie },
    });
    const { playerId } = me.json() as { playerId: string };
    await pool.query(`update players set role = 'admin' where player_id = $1`, [
      playerId,
    ]);
    const go = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/actions`,
      headers: { cookie },
      payload: { actionId: "go" },
    });
    expect((go.json() as { ok: boolean }).ok).toBe(true);
    return { cookie, sessionId };
  }

  async function publish(next: PortableCampaign): Promise<void> {
    published = next;
    const refreshed = await app.inject({
      method: "POST",
      url: "/api/content/refresh",
      headers: { authorization: `Bearer ${REFRESH_SECRET}` },
    });
    expect(refreshed.statusCode).toBe(200);
  }

  /**
   * Resume is an adoption point (contract C25): the engine offers the current version and the
   * session adopts it or stays pinned. The session is not finished afterwards, since an ended
   * session is not active and would drop out of the count either way.
   */
  async function resume(cookie: string, sessionId: string): Promise<void> {
    const resumed = await app.inject({
      method: "POST",
      url: `/api/sessions/${sessionId}/resume`,
      headers: { cookie },
    });
    expect(resumed.statusCode).toBe(200);
    expect(
      (resumed.json() as { scene: { body: { text: string } } }).scene.body.text,
    ).toBe("In the middle.");
  }

  async function sessionVersion(sessionId: string): Promise<string> {
    const { rows } = await pool.query<{ campaign_version: string }>(
      "select campaign_version from sessions where session_id = $1",
      [sessionId],
    );
    return rows[0]!.campaign_version;
  }

  async function pinned(cookie: string): Promise<unknown> {
    const status = await app.inject({
      method: "GET",
      url: "/api/admin/content/status",
      headers: { cookie },
    });
    expect(status.statusCode).toBe(200);
    return (status.json() as { pinned: unknown }).pinned;
  }

  it("reports nothing pinned while every session is on the current version", async () => {
    const { cookie, sessionId } = await adminOnMid();
    expect(await sessionVersion(sessionId)).toBe("1.0.0");
    expect(await pinned(cookie)).toEqual([]);
  });

  it("counts a session that cannot adopt a version without a node map", async () => {
    const { cookie, sessionId } = await adminOnMid();
    await publish(v2Unmapped);
    await resume(cookie, sessionId);

    expect(await sessionVersion(sessionId)).toBe("1.0.0");
    expect(await pinned(cookie)).toEqual([
      { campaignId: "p", version: "1.0.0", sessions: 1 },
    ]);
  });

  it("counts nothing once a node map carries the session onto the new version", async () => {
    const { cookie, sessionId } = await adminOnMid();
    await publish(v2Mapped);
    await resume(cookie, sessionId);

    expect(await sessionVersion(sessionId)).toBe("2.0.0");
    expect(await pinned(cookie)).toEqual([]);
  });
});
