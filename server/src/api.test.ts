/**
 * Integration tests against a real Postgres -- `DATABASE_URL` must point at a running
 * instance with the migrations applied (server/docker-compose.yml's `db` service, which
 * publishes 5432 to the host for exactly this reason, locally; the
 * `postgres:17` service container in CI's `server` job). Exercises the properties the
 * plan's Verification section names: port conformance (durability, not just the
 * in-memory cache), replay verify (byte-identical, and a genuine mismatch), and
 * cross-player authorization.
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
import { buildApp } from "./app.js";
import { resetContentEpochs } from "./content/reset.js";

const databaseUrl = process.env.DATABASE_URL;
const describeIfDb = databaseUrl ? describe : describe.skip;

function cookieFrom(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== "string")
    throw new Error("no Set-Cookie header in response");
  return value.split(";")[0]!;
}

/** Like `cookieFrom`, but for a response that may carry more than one `Set-Cookie` --
 *  the OAuth callback clears `sza_oauth_state` *and* sets `sza_session`, in that order, so
 *  grabbing index 0 there silently returns the wrong one. */
function sessionCookieFrom(response: {
  headers: Record<string, unknown>;
}): string {
  const raw = response.headers["set-cookie"];
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const sessionSet = values.find(
    (v): v is string => typeof v === "string" && v.startsWith("sza_session="),
  );
  if (!sessionSet)
    throw new Error("no sza_session Set-Cookie header in response");
  return sessionSet.split(";")[0]!;
}

describeIfDb("server API", () => {
  let pool: Pool;
  let app: FastifyInstance;

  beforeAll(async () => {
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
      "truncate content_sources, badges, achievements, auth_sessions, saves, sessions, players restart identity cascade",
    );
    await resetContentEpochs(pool);
    app = await buildApp(pool, {
      siteUrl: "http://localhost:5173",
      apiUrl: "http://localhost:8787",
    });
  });

  // A bare GET no longer mints (see "does not mint a guest on a bare GET" below) --
  // every other test needs a real cookie to attach to its own requests, so this goes
  // through the one route that always mints: creating a session.
  async function guestCookie(): Promise<string> {
    const response = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { campaignId: "what-would-lucifer-do" },
    });
    expect(response.statusCode, response.body).toBe(200);
    return cookieFrom(response);
  }

  it("mints a guest identity on first contact", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { campaignId: "what-would-lucifer-do" },
    });
    expect(response.statusCode).toBe(200);
    const me = await app.inject({
      method: "GET",
      url: "/api/me",
      headers: { cookie: cookieFrom(response) },
    });
    expect(me.json()).toMatchObject({ kind: "guest" });
    // A successful response must be a durable session on the current publication, not
    // merely a guest cookie minted before admission/fencing refused the session.
    const { rows } = await pool.query(
      `select s.campaign_version from sessions s
         join content_current c on c.singleton
         join content_publication_entries e on e.publication_id=c.publication_id
          and e.campaign_id=s.campaign_id and e.campaign_version=s.campaign_version
        where s.session_id=$1`,
      [response.json().sessionId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].campaign_version).toBeTruthy();
  });

  it("does not mint a guest on a bare GET (/api/me, /api/saves)", async () => {
    const me = await app.inject({ method: "GET", url: "/api/me" });
    expect(me.headers["set-cookie"]).toBeUndefined();
    expect(me.json()).toMatchObject({ playerId: null, kind: "anonymous" });

    const saves = await app.inject({ method: "GET", url: "/api/saves" });
    expect(saves.headers["set-cookie"]).toBeUndefined();
    expect(saves.json()).toMatchObject({ saves: [] });

    const { rows } = await pool.query("select count(*)::int from players");
    expect(rows[0].count).toBe(0);
  });

  it("serves platform-wide stats with no cookie and mints nothing", async () => {
    const response = await app.inject({ method: "GET", url: "/api/stats" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["set-cookie"]).toBeUndefined();
    const body = response.json() as Record<string, unknown>;
    // Guards the ::int casts in stats.ts -- `pg` returns an uncast count as a string.
    for (const key of [
      "players",
      "sessions",
      "sessionsFinished",
      "campaignsPlayed",
      "stepsTaken",
      "achievementsUnlocked",
      "badgesUnlocked",
    ]) {
      expect(typeof body[key]).toBe("number");
    }
    const { rows } = await pool.query("select count(*)::int from players");
    expect(rows[0].count).toBe(0);
  });

  it("evaluates badges for a guest and returns an empty list for an anonymous request", async () => {
    const anonymous = await app.inject({ method: "GET", url: "/api/badges" });
    expect(anonymous.headers["set-cookie"]).toBeUndefined();
    expect(anonymous.json()).toEqual({ badges: [], records: null });

    const cookie = await guestCookie();
    const first = await app.inject({
      method: "GET",
      url: "/api/badges",
      headers: { cookie },
    });
    const body = first.json() as {
      badges: { badgeId: string; unlockedAt: string }[];
    };
    expect(body.badges.map((b) => b.badgeId)).toContain("first-steps");

    // Idempotent: re-evaluating doesn't move unlockedAt for a badge already held.
    const second = await app.inject({
      method: "GET",
      url: "/api/badges",
      headers: { cookie },
    });
    const secondBody = second.json() as {
      badges: { badgeId: string; unlockedAt: string }[];
    };
    expect(
      secondBody.badges.find((b) => b.badgeId === "first-steps")?.unlockedAt,
    ).toBe(body.badges.find((b) => b.badgeId === "first-steps")?.unlockedAt);
  });

  it("lists the campaign catalog", async () => {
    const response = await app.inject({ method: "GET", url: "/api/campaigns" });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { campaigns: { campaignId: string }[] };
    expect(
      body.campaigns.some((c) => c.campaignId === "what-would-lucifer-do"),
    ).toBe(true);
  });

  it("accepts a bodyless POST declaring application/json (saveGame, resumeSession, loadGame all send this)", async () => {
    // Regression: RemoteSessionStore (src/play/remote-store.ts) used to set
    // `content-type: application/json` on every request regardless of whether it sent a
    // body. Fastify's JSON parser rejects that combination outright
    // (FST_ERR_CTP_EMPTY_JSON_BODY), which turned every save/resume/load in remote mode
    // into a 500 -- caught by an end-to-end browser run, not by app.inject() defaults,
    // since inject() doesn't set this header unless asked. Pinned here explicitly.
    const cookie = await guestCookie();
    const created = await app
      .inject({
        method: "POST",
        url: "/api/sessions",
        headers: { cookie },
        payload: { campaignId: "what-would-lucifer-do" },
      })
      .then((r) => r.json() as { sessionId: string });

    const response = await app.inject({
      method: "POST",
      url: `/api/sessions/${created.sessionId}/save`,
      headers: { cookie, "content-type": "application/json" },
    });

    expect(response.statusCode).toBe(200);
  });

  it("persists a session across a fresh store instance (port conformance)", async () => {
    const cookie = await guestCookie();

    const created = await app
      .inject({
        method: "POST",
        url: "/api/sessions",
        headers: { cookie },
        payload: {
          campaignId: "what-would-lucifer-do",
          seed: "conformance-seed",
        },
      })
      .then((r) => r.json() as { sessionId: string });

    await app.inject({
      method: "POST",
      url: `/api/sessions/${created.sessionId}/actions`,
      headers: { cookie },
      payload: { actionId: "laugh" },
    });

    // Discard this store and build a fresh one over the same Postgres -- proves
    // durability, not the in-memory write-through cache.
    const freshApp = await buildApp(pool, {
      siteUrl: "http://localhost:5173",
      apiUrl: "http://localhost:8787",
    });
    const resumed = await freshApp.inject({
      method: "POST",
      url: `/api/sessions/${created.sessionId}/resume`,
      headers: { cookie },
    });
    await freshApp.close();

    expect(resumed.statusCode).toBe(200);
    const scene = (resumed.json() as { scene: { body: { text: string } } })
      .scene;
    expect(scene.body.text).toContain("Correct");
  });

  it("refuses one of two concurrent moves against the same session rather than losing it", async () => {
    const cookie = await guestCookie();
    const created = await app
      .inject({
        method: "POST",
        url: "/api/sessions",
        headers: { cookie },
        payload: {
          campaignId: "what-would-lucifer-do",
          seed: "concurrency-seed",
        },
      })
      .then((r) => r.json() as { sessionId: string });

    // Two independent store instances over the same Postgres -- the "two tabs" scenario,
    // and the shape a second replica would produce. Each has its own in-memory cache and
    // its own per-session lock, so nothing in-process serializes these two submissions
    // against each other; only the compare-and-swap in persistence.ts's `sessions.put`
    // can.
    const tabA = await buildApp(pool, {
      siteUrl: "http://localhost:5173",
      apiUrl: "http://localhost:8787",
    });
    const tabB = await buildApp(pool, {
      siteUrl: "http://localhost:5173",
      apiUrl: "http://localhost:8787",
    });
    try {
      // Both read the same starting state before either writes, by resuming first --
      // mirroring two tabs that both loaded the session before either player moved.
      await tabA.inject({
        method: "POST",
        url: `/api/sessions/${created.sessionId}/resume`,
        headers: { cookie },
      });
      await tabB.inject({
        method: "POST",
        url: `/api/sessions/${created.sessionId}/resume`,
        headers: { cookie },
      });

      const [resultA, resultB] = await Promise.all([
        tabA.inject({
          method: "POST",
          url: `/api/sessions/${created.sessionId}/actions`,
          headers: { cookie },
          payload: { actionId: "laugh" },
        }),
        tabB.inject({
          method: "POST",
          url: `/api/sessions/${created.sessionId}/actions`,
          headers: { cookie },
          payload: { actionId: "laugh" },
        }),
      ]);

      const statuses = [resultA.statusCode, resultB.statusCode].sort();
      // Exactly one success, one explicit refusal -- never two 200s (the lost update
      // this guards against) and never a request that just hangs or times out. The
      // refusal is `concurrent_modification` (409), not a `storage_failure` (503): the
      // adapter's conflict carries the engine's `SESSION_PERSISTENCE_CONFLICT` brand.
      expect(statuses).toEqual([200, 409]);
    } finally {
      await tabA.close();
      await tabB.close();
    }
  });

  it("verifies a played session replays byte-identical, and catches a corrupted blob", async () => {
    const cookie = await guestCookie();
    const created = await app
      .inject({
        method: "POST",
        url: "/api/sessions",
        headers: { cookie },
        payload: { campaignId: "what-would-lucifer-do", seed: "verify-seed" },
      })
      .then((r) => r.json() as { sessionId: string });

    await app.inject({
      method: "POST",
      url: `/api/sessions/${created.sessionId}/actions`,
      headers: { cookie },
      payload: { actionId: "laugh" },
    });

    const verified = await app.inject({
      method: "POST",
      url: `/api/sessions/${created.sessionId}/replay/verify`,
      headers: { cookie },
    });
    expect(verified.json()).toMatchObject({ ok: true });

    await pool.query(
      `update sessions set blob = replace(blob, '"turn":2', '"turn":99') where session_id = $1`,
      [created.sessionId],
    );

    const corrupted = await app.inject({
      method: "POST",
      url: `/api/sessions/${created.sessionId}/replay/verify`,
      headers: { cookie },
    });
    expect(corrupted.json()).toMatchObject({ ok: false });
  });

  it("answers a player who does not own a session as if it did not exist", async () => {
    const ownerCookie = await guestCookie();
    const created = await app
      .inject({
        method: "POST",
        url: "/api/sessions",
        headers: { cookie: ownerCookie },
        payload: { campaignId: "what-would-lucifer-do", seed: "auth-seed" },
      })
      .then((r) => r.json() as { sessionId: string });

    const strangerCookie = await guestCookie();
    const response = await app.inject({
      method: "GET",
      url: `/api/sessions/${created.sessionId}/scene`,
      headers: { cookie: strangerCookie },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe("unknown_session");
  });

  it("denies a session with no recorded owner to anyone -- not reachable by id alone", async () => {
    const created = await app
      .inject({
        method: "POST",
        url: "/api/sessions",
        payload: {
          campaignId: "what-would-lucifer-do",
          seed: "unowned-seed",
        },
      })
      .then((r) => r.json() as { sessionId: string });

    await pool.query(
      "update sessions set profile_id = null where session_id = $1",
      [created.sessionId],
    );

    const cookie = await guestCookie();
    const response = await app.inject({
      method: "GET",
      url: `/api/sessions/${created.sessionId}/scene`,
      headers: { cookie },
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe("unknown_session");
  });

  it("still 404s a nonexistent session id, rather than the ownership guard preempting it", async () => {
    const cookie = await guestCookie();
    const response = await app.inject({
      method: "GET",
      url: "/api/sessions/00000000-0000-0000-0000-000000000000/scene",
      headers: { cookie },
    });

    expect(response.statusCode).toBe(404);
  });

  // #86: a 403 for someone else's id beside a 404 for a missing one told any caller holding a
  // candidate id that it was live. A non-owner now gets the unknown id's own answer, byte for byte.
  it("answers a non-owner exactly as it answers an id that was never issued", async () => {
    const ownerCookie = await guestCookie();
    const { sessionId } = await app
      .inject({
        method: "POST",
        url: "/api/sessions",
        headers: { cookie: ownerCookie },
        payload: { campaignId: "what-would-lucifer-do", seed: "probe-seed" },
      })
      .then((r) => r.json() as { sessionId: string });
    const { saveId } = await app
      .inject({
        method: "POST",
        url: `/api/sessions/${sessionId}/save`,
        headers: { cookie: ownerCookie },
      })
      .then((r) => r.json() as { saveId: string });
    const strangerCookie = await guestCookie();
    const never = "00000000-0000-4000-8000-000000000000";

    const routes = (session: string, save: string) =>
      [
        ["GET", `/api/sessions/${session}/scene`],
        ["GET", `/api/sessions/${session}/view`],
        ["GET", `/api/sessions/${session}/strings`],
        ["GET", `/api/sessions/${session}/replay`],
        ["POST", `/api/sessions/${session}/replay/verify`],
        ["POST", `/api/sessions/${session}/resume`],
        ["POST", `/api/sessions/${session}/actions/preview`, { actionId: "x" }],
        ["POST", `/api/sessions/${session}/actions`, { actionId: "x" }],
        ["POST", `/api/sessions/${session}/save`],
        ["POST", `/api/sessions/${session}/branch`, { atSeq: 0 }],
        ["POST", `/api/saves/${save}/load`],
        [
          "DELETE",
          `/api/saves/${save}`,
          { expectedSavedAt: "1970-01-01T00:00:00.000Z" },
        ],
      ] as const;
    const answer = async ([method, url, payload]: readonly [
      "GET" | "POST" | "DELETE",
      string,
      object?,
    ]) => {
      const response = await app.inject({
        method,
        url,
        headers: { cookie: strangerCookie },
        ...(payload ? { payload } : {}),
      });
      return { status: response.statusCode, body: response.body };
    };

    const owned = routes(sessionId, saveId);
    const unknown = routes(never, never);
    for (const [index, route] of owned.entries()) {
      const theirs = await answer(route);
      expect(theirs.status, `${route[0]} ${route[1]}`).toBe(404);
      expect(theirs, `${route[0]} ${route[1]}`).toEqual(
        await answer(unknown[index]!),
      );
    }
  });

  it("denies replay of a session to a player who does not own it", async () => {
    const ownerCookie = await guestCookie();
    const created = await app
      .inject({
        method: "POST",
        url: "/api/sessions",
        headers: { cookie: ownerCookie },
        payload: {
          campaignId: "what-would-lucifer-do",
          seed: "replay-auth-seed",
        },
      })
      .then((r) => r.json() as { sessionId: string });

    const strangerCookie = await guestCookie();
    const replayResponse = await app.inject({
      method: "GET",
      url: `/api/sessions/${created.sessionId}/replay`,
      headers: { cookie: strangerCookie },
    });
    expect(replayResponse.statusCode).toBe(404);

    const branchResponse = await app.inject({
      method: "POST",
      url: `/api/sessions/${created.sessionId}/branch`,
      headers: { cookie: strangerCookie },
      payload: { atSeq: 0 },
    });
    expect(branchResponse.statusCode).toBe(404);
  });

  it("branches a session at a past step without mutating the original", async () => {
    const cookie = await guestCookie();
    const created = await app
      .inject({
        method: "POST",
        url: "/api/sessions",
        headers: { cookie },
        payload: { campaignId: "what-would-lucifer-do", seed: "branch-seed" },
      })
      .then((r) => r.json() as { sessionId: string });

    const startingScene = await app
      .inject({
        method: "GET",
        url: `/api/sessions/${created.sessionId}/scene`,
        headers: { cookie },
      })
      .then((r) => r.json());

    await app.inject({
      method: "POST",
      url: `/api/sessions/${created.sessionId}/actions`,
      headers: { cookie },
      payload: { actionId: "laugh" },
    });

    const afterActionScene = await app
      .inject({
        method: "GET",
        url: `/api/sessions/${created.sessionId}/scene`,
        headers: { cookie },
      })
      .then((r) => r.json());

    // atSeq: 1 replays exactly the one submitted action -- the branch should land on the
    // same scene the original session is already sitting on, under a new session id.
    const branchedAtCurrent = await app
      .inject({
        method: "POST",
        url: `/api/sessions/${created.sessionId}/branch`,
        headers: { cookie },
        payload: { atSeq: 1 },
      })
      .then((r) => r.json() as { sessionId: string; scene: unknown });
    expect(branchedAtCurrent.sessionId).not.toBe(created.sessionId);
    expect(branchedAtCurrent.scene).toEqual(afterActionScene);

    // atSeq: 0 replays nothing -- a genuine "branch from the past", landing back on the
    // starting scene rather than where the original session is now.
    const branchedAtStart = await app
      .inject({
        method: "POST",
        url: `/api/sessions/${created.sessionId}/branch`,
        headers: { cookie },
        payload: { atSeq: 0 },
      })
      .then((r) => r.json() as { sessionId: string; scene: unknown });
    expect(branchedAtStart.scene).toEqual(startingScene);

    // The original session's own state is untouched by either branch.
    const stillAfterAction = await app
      .inject({
        method: "GET",
        url: `/api/sessions/${created.sessionId}/scene`,
        headers: { cookie },
      })
      .then((r) => r.json());
    expect(stillAfterAction).toEqual(afterActionScene);
  });

  it("erases one story's runs and saves for their owner only", async () => {
    const play = async (cookie: string, campaignId: string) => {
      const { sessionId } = await app
        .inject({
          method: "POST",
          url: "/api/sessions",
          headers: { cookie },
          payload: { campaignId },
        })
        .then((r) => r.json() as { sessionId: string });
      const { saveId } = await app
        .inject({
          method: "POST",
          url: `/api/sessions/${sessionId}/save`,
          headers: { cookie },
        })
        .then((r) => r.json() as { saveId: string });
      // Loading a save makes a second run of the same story.
      await app.inject({
        method: "POST",
        url: `/api/saves/${saveId}/load`,
        headers: { cookie },
      });
    };
    const owner = await guestCookie();
    const other = await guestCookie();
    await play(owner, "what-would-lucifer-do");
    await play(owner, "bulgaria-bureaucracy");
    await play(other, "what-would-lucifer-do");
    const held = async (cookie: string) => {
      const get = (url: string) =>
        app.inject({ method: "GET", url, headers: { cookie } });
      const { saves } = (await get("/api/saves")).json() as {
        saves: { campaignId: string }[];
      };
      const { progress } = (await get("/api/progress")).json() as {
        progress: { campaignId: string; sessionCount: number }[];
      };
      return {
        saves: saves.map((s) => s.campaignId).sort(),
        runs: Object.fromEntries(
          progress.map((p) => [p.campaignId, p.sessionCount]),
        ),
      };
    };
    const before = await held(other);

    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await app.inject({
        method: "DELETE",
        url: "/api/campaigns/what-would-lucifer-do/progress",
        headers: { cookie: owner },
      });
      expect(response.statusCode).toBe(200);
    }

    const after = await held(owner);
    expect(after.saves).toEqual(["bulgaria-bureaucracy"]);
    expect(Object.keys(after.runs)).toEqual(["bulgaria-bureaucracy"]);
    expect(await held(other)).toEqual(before);
  });

  it("lists and deletes a player's own saves through the store, not a bespoke query", async () => {
    const cookie = await guestCookie();
    const created = await app
      .inject({
        method: "POST",
        url: "/api/sessions",
        headers: { cookie },
        payload: { campaignId: "what-would-lucifer-do", seed: "list-seed" },
      })
      .then((r) => r.json() as { sessionId: string });
    const saved = await app
      .inject({
        method: "POST",
        url: `/api/sessions/${created.sessionId}/save`,
        headers: { cookie },
      })
      .then((r) => r.json() as { saveId: string; savedAtSeq: number });

    const listed = await app
      .inject({ method: "GET", url: "/api/saves", headers: { cookie } })
      .then(
        (r) =>
          r.json() as {
            saves: { saveId: string; campaignId: string; savedAt: string }[];
          },
      );
    const listedSave = listed.saves.find((s) => s.saveId === saved.saveId);
    expect(listedSave).toMatchObject({ campaignId: "what-would-lucifer-do" });
    expect(listedSave?.savedAt).toBeTruthy();

    const strangerCookie = await guestCookie();
    const deniedDelete = await app.inject({
      method: "DELETE",
      url: `/api/saves/${saved.saveId}`,
      headers: { cookie: strangerCookie },
      payload: { expectedSavedAt: listedSave!.savedAt },
    });
    expect(deniedDelete.statusCode).toBe(404);
    expect(deniedDelete.json().error.code).toBe("unknown_save");

    // The engine's own `deleteSave` compares `expectedSavedAt` against the stored record
    // before ever reaching persistence -- a stale precondition is `concurrent_modification`
    // (409), not a silent no-op, and the save is still listed afterward.
    const wrongPrecondition = await app.inject({
      method: "DELETE",
      url: `/api/saves/${saved.saveId}`,
      headers: { cookie },
      payload: { expectedSavedAt: "1970-01-01T00:00:00.000Z" },
    });
    expect(wrongPrecondition.statusCode).toBe(409);
    const stillListed = await app
      .inject({ method: "GET", url: "/api/saves", headers: { cookie } })
      .then((r) => r.json() as { saves: { saveId: string }[] });
    expect(stillListed.saves.map((s) => s.saveId)).toContain(saved.saveId);

    // No body at all, or one without the precondition, is the caller's mistake: 400, not
    // the 500 an unguarded read of `body.expectedSavedAt` used to throw. The save stays.
    for (const payload of [undefined, {}]) {
      const missing = await app.inject({
        method: "DELETE",
        url: `/api/saves/${saved.saveId}`,
        headers: { cookie },
        ...(payload ? { payload } : {}),
      });
      expect(missing.statusCode).toBe(400);
      expect(missing.json().error.code).toBe("missing_expected_saved_at");
    }

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/saves/${saved.saveId}`,
      headers: { cookie },
      payload: { expectedSavedAt: listedSave!.savedAt },
    });
    expect(deleted.statusCode).toBe(200);

    const afterDelete = await app
      .inject({ method: "GET", url: "/api/saves", headers: { cookie } })
      .then((r) => r.json() as { saves: { saveId: string }[] });
    expect(afterDelete.saves.map((s) => s.saveId)).not.toContain(saved.saveId);
  });

  // The internal `players.player_id` is what keeps the eventual Platform identity handover
  // (SubZeroDev.Platform design/90-decisions.md) a retrofit rather than a migration -- that
  // only holds if nothing outside `/api/me` ever echoes it back to the client, in a
  // response body or a URL, giving a caller something to correlate against another
  // player's data by. Walks every route that touches a real session/save/transfer, not
  // just the ones that historically leaked it (routes/transfer.ts's old `{ playerId }` in
  // its redeem response).
  it("keeps the internal player identifier out of every response but /api/me", async () => {
    const cookie = await guestCookie();
    const me = await app
      .inject({ method: "GET", url: "/api/me", headers: { cookie } })
      .then((r) => r.json() as { playerId: string });
    const playerId = me.playerId;
    expect(playerId).toBeTruthy();

    const otherCookie = await guestCookie();

    function assertOpaque(label: string, body: unknown): void {
      expect(JSON.stringify(body), label).not.toContain(playerId);
    }

    const created = await app
      .inject({
        method: "POST",
        url: "/api/sessions",
        headers: { cookie },
        payload: { campaignId: "what-would-lucifer-do", seed: "opaque-seed" },
      })
      .then((r) => r.json() as { sessionId: string });
    assertOpaque("POST /api/sessions", created);

    const sessionId = created.sessionId;
    const routes: { method: "GET" | "POST"; url: string; payload?: unknown }[] =
      [
        { method: "GET", url: "/api/campaigns" },
        { method: "GET", url: "/api/saves" },
        { method: "GET", url: "/api/profile/settings" },
        { method: "GET", url: "/api/ranking" },
        { method: "POST", url: `/api/sessions/${sessionId}/resume` },
        { method: "GET", url: `/api/sessions/${sessionId}/scene` },
        { method: "GET", url: `/api/sessions/${sessionId}/view` },
        { method: "GET", url: `/api/sessions/${sessionId}/strings` },
        {
          method: "POST",
          url: `/api/sessions/${sessionId}/actions/preview`,
          payload: { actionId: "laugh" },
        },
        {
          method: "POST",
          url: `/api/sessions/${sessionId}/actions`,
          payload: { actionId: "laugh" },
        },
        { method: "POST", url: `/api/sessions/${sessionId}/save` },
        { method: "GET", url: `/api/sessions/${sessionId}/replay` },
        { method: "POST", url: `/api/sessions/${sessionId}/replay/verify` },
        {
          method: "POST",
          url: `/api/sessions/${sessionId}/branch`,
          payload: { atSeq: 0 },
        },
      ];

    for (const route of routes) {
      const response = await app.inject({
        method: route.method,
        url: route.url,
        headers: { cookie },
        ...(route.payload ? { payload: route.payload } : {}),
      });
      assertOpaque(`${route.method} ${route.url}`, response.json());
      expect(route.url).not.toContain(playerId);
    }

    const savedFor = await app
      .inject({ method: "GET", url: "/api/saves", headers: { cookie } })
      .then((r) => r.json() as { saves: { saveId: string }[] });
    const saveId = savedFor.saves[0]!.saveId;
    const loaded = await app.inject({
      method: "POST",
      url: `/api/saves/${saveId}/load`,
      headers: { cookie },
    });
    assertOpaque("POST /api/saves/:saveId/load", loaded.json());
    expect(`/api/saves/${saveId}/load`).not.toContain(playerId);

    const transferCreated = await app
      .inject({
        method: "POST",
        url: "/api/transfer/create",
        headers: { cookie },
      })
      .then((r) => r.json() as { code: string });
    assertOpaque("POST /api/transfer/create", transferCreated);

    const redeemed = await app.inject({
      method: "POST",
      url: "/api/transfer/redeem",
      headers: { cookie: otherCookie },
      payload: { code: transferCreated.code },
    });
    assertOpaque("POST /api/transfer/redeem", redeemed.json());

    // The one route this feature adds a *second* public identifier specifically to keep
    // this invariant true for: a public profile is reached by `profile_slug`, and its
    // response must still never contain the internal `player_id`.
    const visibility = await app
      .inject({
        method: "POST",
        url: "/api/profile/visibility",
        headers: { cookie },
        payload: { public: true },
      })
      .then((r) => r.json() as { slug: string });
    const publicProfile = await app.inject({
      method: "GET",
      url: `/api/profile/${visibility.slug}`,
    });
    assertOpaque("GET /api/profile/:slug", publicProfile.json());
    expect(visibility.slug).not.toContain(playerId);
  });

  // Regression for issue #14: mergePlayers used to repoint sessions and saves but not
  // achievements, so the foreign key's `on delete cascade` deleted them along with the
  // merged-away player row. This is the redeeming-device side of that bug -- the
  // second-device-sign-in side is covered directly in principal.test.ts, since exercising
  // it through routes/identity.ts needs a real OAuth round trip nothing here mocks.
  it("carries the redeeming device's achievements through a transfer-code redeem", async () => {
    const sourceCookie = await guestCookie();
    const redeemerCookie = await guestCookie();

    const redeemerId = await app
      .inject({
        method: "GET",
        url: "/api/me",
        headers: { cookie: redeemerCookie },
      })
      .then((r) => (r.json() as { playerId: string }).playerId);
    await pool.query(
      `insert into achievements (player_id, campaign_id, achievement_id) values ($1, 'test-campaign', 'chapter-one')`,
      [redeemerId],
    );

    const created = await app
      .inject({
        method: "POST",
        url: "/api/transfer/create",
        headers: { cookie: sourceCookie },
      })
      .then((r) => r.json() as { code: string });

    const redeemed = await app.inject({
      method: "POST",
      url: "/api/transfer/redeem",
      headers: { cookie: redeemerCookie },
      payload: { code: created.code },
    });
    expect(redeemed.statusCode).toBe(200);

    // rotateSession (principal.ts) deletes the redeemer's old auth_sessions row and issues
    // a fresh one bound to the merge target, so the *old* cookie no longer resolves to
    // anything -- has to pick up the Set-Cookie this response just issued, not reuse
    // redeemerCookie. That new cookie now authenticates as the source player -- the merge
    // target -- so /api/me is the one place this repo's own rules allow reading playerId
    // back (see the opacity test above), and the natural way to find where the achievement
    // should have landed.
    const mergedId = await app
      .inject({
        method: "GET",
        url: "/api/me",
        headers: { cookie: cookieFrom(redeemed) },
      })
      .then((r) => (r.json() as { playerId: string }).playerId);

    const { rows } = await pool.query(
      `select achievement_id from achievements where player_id = $1`,
      [mergedId],
    );
    expect(rows.map((row) => row.achievement_id)).toEqual(["chapter-one"]);
  });

  it("GET /api/ranking is public and never mints a player, cookie or not", async () => {
    const before = await pool.query<{ n: number }>(
      "select count(*)::int as n from players",
    );
    const response = await app.inject({ method: "GET", url: "/api/ranking" });
    expect(response.statusCode).toBe(200);
    const after = await pool.query<{ n: number }>(
      "select count(*)::int as n from players",
    );
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });

  it("masks an email-shaped display name on the ranking board", async () => {
    const cookie = await guestCookie();
    const { playerId } = await app
      .inject({ method: "GET", url: "/api/me", headers: { cookie } })
      .then((r) => r.json() as { playerId: string });
    await pool.query(
      `update players set display_name = 'someone@example.com' where player_id = $1`,
      [playerId],
    );
    await app.inject({
      method: "POST",
      url: "/api/profile/visibility",
      headers: { cookie },
      payload: { public: true },
    });
    // Needs two more public profiles to clear the ranked-player floor for a crown, but
    // the masking rule applies to every row regardless -- this just keeps the assertion
    // from depending on that floor.
    for (let i = 0; i < 2; i++) {
      const filler = await guestCookie();
      await app.inject({
        method: "POST",
        url: "/api/profile/visibility",
        headers: { cookie: filler },
        payload: { public: true },
      });
    }

    const body = await app
      .inject({ method: "GET", url: "/api/ranking" })
      .then((r) => r.json());
    expect(JSON.stringify(body)).not.toContain("someone@example.com");
    const entries = (body as { entries: { displayName: string }[] }).entries;
    expect(
      entries.find((e) => e.displayName === "Anonymous Operator"),
    ).toBeTruthy();
  });

  // The preview loop in docs/preview.md rests entirely on these two: a listed origin has
  // to be able to *write*, or a preview build can't save a game, and an unlisted one has
  // to stay rejected, or `PREVIEW_ORIGINS` would be a way to turn the check off.
  it("accepts a write from a configured preview origin and still refuses an unlisted one", async () => {
    const preview = await buildApp(pool, {
      siteUrl: "http://localhost:5173",
      apiUrl: "http://localhost:8787",
      // Trailing slash on purpose: `app.ts` normalizes through `URL` precisely so a value
      // written this way still matches the bare `Origin` header a browser sends.
      previewOrigins: ["https://dev.adventures.subzerodev.com/"],
    });
    try {
      const allowed = await preview.inject({
        method: "POST",
        url: "/api/sessions",
        headers: { origin: "https://dev.adventures.subzerodev.com" },
        payload: { campaignId: "what-would-lucifer-do" },
      });
      expect(allowed.statusCode).toBe(200);

      const refused = await preview.inject({
        method: "POST",
        url: "/api/sessions",
        headers: { origin: "https://not-a-preview.example.com" },
        payload: { campaignId: "what-would-lucifer-do" },
      });
      expect(refused.statusCode).toBe(403);
      expect((refused.json() as { error: { code: string } }).error.code).toBe(
        "forbidden_origin",
      );
    } finally {
      await preview.close();
    }
  });

  it("keeps SITE_URL as the only allowed origin when no preview origin is configured", async () => {
    const refused = await app.inject({
      method: "POST",
      url: "/api/sessions",
      headers: { origin: "https://dev.adventures.subzerodev.com" },
      payload: { campaignId: "what-would-lucifer-do" },
    });
    expect(refused.statusCode).toBe(403);
  });

  // The docs/preview.md localhost-sign-in loop rests on this: DEV_IDENTITY has to drive
  // the exact same start -> state cookie -> callback -> upgradeViaIdentity path a real
  // provider's callback does, all the way through to a member cookie -- not a shortcut
  // that merely looks like sign-in from the frontend's side.
  it("upgrades a guest to a member through the dev identity provider's real start/callback flow", async () => {
    const originalDevIdentity = process.env.DEV_IDENTITY;
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.DEV_IDENTITY = "1";
    process.env.NODE_ENV = "development";
    let devApp: FastifyInstance | undefined;
    try {
      devApp = await buildApp(pool, {
        siteUrl: "http://localhost:5173",
        apiUrl: "http://localhost:8787",
        inviteRequests: {
          provider: "dev",
          subject: "local-dev",
          intakeEnabled: true,
          mailer: { send: async () => undefined },
        },
      });

      const cookie = await (async () => {
        const response = await devApp!.inject({
          method: "POST",
          url: "/api/sessions",
          payload: { campaignId: "what-would-lucifer-do" },
        });
        return cookieFrom(response);
      })();

      const guest = await devApp.inject({
        method: "GET",
        url: "/api/me",
        headers: { cookie },
      });
      expect(guest.json()).toMatchObject({
        kind: "guest",
        inviteRequestsEnabled: true,
      });
      const invite = await devApp.inject({
        method: "POST",
        url: "/api/invite-requests",
        payload: { email: "adventures-dev-guest@example.test" },
      });
      expect(invite.statusCode).toBe(202);
      expect(invite.headers["set-cookie"]).toBeUndefined();

      const start = await devApp.inject({
        method: "GET",
        url: "/api/auth/dev/start",
        headers: { cookie },
      });
      expect(start.statusCode).toBe(302);
      const stateCookie = cookieFrom(start);
      const callbackUrl = start.headers.location as string;
      expect(callbackUrl).toContain("/api/auth/dev/callback");

      const callback = await devApp.inject({
        method: "GET",
        url: callbackUrl,
        headers: { cookie: `${cookie}; ${stateCookie}` },
      });
      expect(callback.statusCode).toBe(302);
      expect(callback.headers.location).toBe("http://localhost:5173");

      const memberCookie = sessionCookieFrom(callback);
      const me = await devApp
        .inject({
          method: "GET",
          url: "/api/me",
          headers: { cookie: memberCookie },
        })
        .then(
          (r) =>
            r.json() as {
              playerId: string;
              kind: string;
              displayName: string | null;
            },
        );
      expect(me.kind).toBe("member");
      expect(me.displayName).toBe("Local Dev");
      expect(me.playerId).toBe(guest.json().playerId);
    } finally {
      await pool.query(
        "delete from invite_requests where email = 'adventures-dev-guest@example.test'",
      );
      await pool.query(
        "delete from invite_request_intake where bucket in ('client:127.0.0.1', 'total')",
      );
      if (devApp) await devApp.close();
      process.env.DEV_IDENTITY = originalDevIdentity;
      process.env.NODE_ENV = originalNodeEnv;
    }
  });
});
