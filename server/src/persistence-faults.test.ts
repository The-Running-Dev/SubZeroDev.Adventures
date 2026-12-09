/**
 * In-process fault injection for the Postgres session adapter (GameEngine register, "Durable
 * adapter recovery is unproven"). A wrapped pool fails a fenced session write at the `COMMIT`:
 * before it is sent, or after it lands but before its reply reaches the adapter (the unknown
 * commit). A wrapped port fails after the adapter acknowledged, as a host crashing between the
 * durable write and the engine publishing it. No proxy process: the faults are thrown where
 * the network would throw them.
 *
 * At each point: what was acknowledged, revision included, survives a host restart; what was
 * not acknowledged is absent or detected, never half-applied (the session row and its
 * `session_epochs` rows, written in one transaction, move together); a stale writer is still
 * refused by the revision compare-and-swap; and the unknown commit is settled by re-reading
 * the row (`persistence.ts`'s `settle`).
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Pool, type PoolClient } from "pg";
import {
  createEngine,
  createInMemoryProfileStore,
  createInMemorySessionStore,
  SESSION_PERSISTENCE_CONFLICT,
  type ContentRegistry,
  type Kind,
  type KindRegistry,
  type SessionPersistence,
  type StoredSessionRecord,
} from "@the-running-dev/game-engine";
import { resetContentEpochs } from "./content/reset.js";
import {
  createPostgresPersistence,
  createSessionPersistenceCounters,
  type SessionPersistenceCounters,
} from "./persistence.js";

const databaseUrl = process.env.DATABASE_URL;
const describeIfDb = databaseUrl ? describe : describe.skip;
const timestamp = "2026-12-09T00:00:00.000Z";

interface CountState {
  count: number;
}

const kind: Kind<CountState> = {
  id: "story-graph",
  version: "1.0.0",
  reasonCodes: [],
  reasonMessages: new Map(),
  eventNames: [],
  initialState: () => ({
    state: { count: 0 },
    status: "active",
    changes: [],
    messages: [],
  }),
  availableActions: () => [
    { id: "bump", labelKey: "test.bump", available: true },
  ],
  advance: (state) => ({
    state: { count: state.count + 1 },
    status: "active",
    changes: [],
    messages: [],
  }),
  scene: (state) => ({ textKey: "test.scene", text: String(state.count) }),
  project: (state) => state,
  validateCampaign: () => ({ ok: true, errors: [], warnings: [] }),
  validateState: () => true,
  outcome: () => ({ terminal: false, terminalId: null }),
};
const kinds = { "story-graph": kind } as unknown as KindRegistry;
const registry: ContentRegistry = {
  campaigns: new Map([
    [
      "test",
      {
        id: "test",
        kindId: "story-graph",
        version: "1",
        titleKey: "test.title",
        content: {},
      },
    ],
  ]),
  strings: new Map([
    ["test.title", "Test"],
    ["test.scene", "Scene"],
    ["test.bump", "Bump"],
  ]),
};

type CommitFault = "before-commit" | "reply-lost";

/** What the wrapped pool does on the next `COMMIT`, once. `beforeRead` runs once, before the
 *  next statement sent through `pool.query` -- the adapter's settlement read. */
interface Faults {
  commit?: CommitFault;
  beforeRead?: () => Promise<void>;
}

const isCommit = (text: unknown) =>
  typeof text === "string" && text.trim().toLowerCase() === "commit";

/** `pool`, with its clients' `COMMIT` failing as `faults` says. Only the methods the adapter
 *  calls are intercepted; everything else is the real pool. */
function faultyPool(pool: Pool, faults: Faults): Pool {
  const faultyClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, property, receiver) {
        if (property !== "query")
          return Reflect.get(target, property, receiver);
        return async (text: unknown, values?: unknown[]) => {
          const fault = isCommit(text) ? faults.commit : undefined;
          if (fault) faults.commit = undefined;
          if (fault === "before-commit")
            throw new Error("connection terminated before COMMIT was sent");
          const result = await target.query(text as string, values);
          if (fault === "reply-lost")
            throw new Error("connection terminated before COMMIT's reply");
          return result;
        };
      },
    });
  return new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "connect")
        return async () => faultyClient(await target.connect());
      if (property === "query")
        return async (text: string, values?: unknown[]) => {
          const hook = faults.beforeRead;
          faults.beforeRead = undefined;
          if (hook) await hook();
          return target.query(text, values);
        };
      return Reflect.get(target, property, receiver);
    },
  });
}

/** The port, failing after the adapter acknowledged its next session write: the row is
 *  durable, and the engine never hears so. */
function crashAfterCommit(persistence: SessionPersistence): {
  persistence: SessionPersistence;
  arm: () => void;
} {
  let armed = false;
  return {
    arm: () => {
      armed = true;
    },
    persistence: {
      ...persistence,
      sessions: {
        ...persistence.sessions,
        async put(record) {
          await persistence.sessions.put(record);
          if (!armed) return;
          armed = false;
          throw new Error("host crashed after COMMIT was acknowledged");
        },
      },
    },
  };
}

function storeOver(persistence: SessionPersistence, now = timestamp) {
  return createInMemorySessionStore({
    engine: createEngine({ kinds, registry }),
    registry,
    profiles: createInMemoryProfileStore(),
    persistence,
    clock: { now: () => now },
  });
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error("expected the call to fail");
    },
    (error: unknown) => error,
  );
}

describeIfDb("Postgres session persistence under injected faults", () => {
  let pool: Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: databaseUrl });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await pool.query(
      "truncate badges, achievements, auth_sessions, saves, sessions, players restart identity cascade",
    );
    await resetContentEpochs(pool);
    // The epoch the fixture campaign's sessions name, so a fenced write records a
    // `session_epochs` row in the same transaction as the session row.
    const publicationId = randomUUID();
    await pool.query(
      "insert into content_publications (publication_id, reason, created_by) values ($1, 'refresh', 'test')",
      [publicationId],
    );
    await pool.query(
      `insert into content_epochs (campaign_id, campaign_version, digest, epoch, reserved_keys,
         first_publication_id, published_kind_id, published_kind_version, published_engine_version)
       values ('test', '1', 'digest', '{}', '[]', $1, 'story-graph', '1.0.0', 'test')`,
      [publicationId],
    );
  });

  /** A host over the wrapped pool, fenced as deployed. */
  function faultyHost(faults: Faults = {}) {
    const counters = createSessionPersistenceCounters();
    const persistence = createPostgresPersistence(
      faultyPool(pool, faults),
      kinds,
      counters,
    );
    return { counters, persistence, store: storeOver(persistence) };
  }

  /** A fresh process: its own pool, adapter and empty cache. */
  async function restarted<T>(
    read: (store: ReturnType<typeof storeOver>) => Promise<T>,
  ): Promise<T> {
    const fresh = new Pool({ connectionString: databaseUrl });
    try {
      return await read(storeOver(createPostgresPersistence(fresh, kinds)));
    } finally {
      await fresh.end();
    }
  }

  /** A revision-0 session, written unfenced: a new session's fence needs a publication's
   *  admission, which is `content/admission.test.ts`'s subject, not this file's. */
  async function seeded(): Promise<string> {
    const { sessionId } = await storeOver(
      createPostgresPersistence(pool, kinds, undefined, { fence: false }),
    ).createSession({ campaignId: "test", audience: "player" });
    return sessionId;
  }

  async function durable(sessionId: string) {
    const { rows } = await pool.query<{
      revision: number;
      blob: string;
      campaign_version: string;
      epochs: number;
    }>(
      `select revision, blob, campaign_version,
         (select count(*)::int from session_epochs e where e.session_id = s.session_id) as epochs
       from sessions s where session_id = $1`,
      [sessionId],
    );
    const row = rows[0]!;
    const state = JSON.parse(row.blob) as {
      kindState: CountState;
      actionLog: unknown[];
    };
    return {
      revision: row.revision,
      count: state.kindState.count,
      steps: state.actionLog.length,
      campaignVersion: row.campaign_version,
      epochs: row.epochs,
    };
  }

  /** The record a writer holding `revision` read, and a different write it would commit
   *  from it. */
  async function staleWriteFrom(
    sessionId: string,
  ): Promise<StoredSessionRecord> {
    const current = (await createPostgresPersistence(pool, kinds).sessions.get(
      sessionId,
    ))!;
    return {
      ...current,
      blob: current.blob.replace(/"count":\d+/, '"count":99'),
      updatedAt: "2026-12-09T00:00:01.000Z",
    };
  }

  async function refusesStaleWriter(sessionId: string): Promise<void> {
    const stale = await staleWriteFrom(sessionId);
    const before = await durable(sessionId);
    expect(
      await failure(createPostgresPersistence(pool, kinds).sessions.put(stale)),
    ).toMatchObject({ name: SESSION_PERSISTENCE_CONFLICT });
    expect(await durable(sessionId)).toEqual(before);
  }

  it("seeds a session the fenced writes record an epoch for", async () => {
    const sessionId = await seeded();
    expect(await durable(sessionId)).toEqual({
      revision: 0,
      count: 0,
      steps: 0,
      campaignVersion: "1",
      epochs: 0,
    });
  });

  it("before COMMIT: the write is absent, reported, and a retry is accepted", async () => {
    const sessionId = await seeded();
    const faults: Faults = {};
    const { store, counters } = faultyHost(faults);

    faults.commit = "before-commit";
    expect(await failure(store.submitAction(sessionId, "bump"))).toMatchObject({
      code: "storage_failure",
    });
    // Rolled back whole: neither the row nor its dependency rows moved.
    expect(await durable(sessionId)).toMatchObject({
      revision: 0,
      count: 0,
      epochs: 0,
    });
    expect(counters.writes).toBe(0);

    // The engine kept its cache, so the retry is the same compare-and-swap.
    expect((await store.submitAction(sessionId, "bump")).ok).toBe(true);
    expect(await durable(sessionId)).toMatchObject({
      revision: 1,
      count: 1,
      steps: 1,
      epochs: 1,
    });

    const scene = await restarted((cold) => cold.getScene(sessionId));
    expect(scene.view).toMatchObject({ kindView: { count: 1 } });
    expect(await durable(sessionId)).toMatchObject({ revision: 1, count: 1 });
    await refusesStaleWriter(sessionId);
  });

  it("COMMIT landed, reply lost: settled as written by re-reading the revision", async () => {
    const sessionId = await seeded();
    const faults: Faults = {};
    const { store, counters } = faultyHost(faults);

    faults.commit = "reply-lost";
    const result = await store.submitAction(sessionId, "bump");
    expect(result.ok).toBe(true);
    expect(counters.writes).toBe(1);
    expect(await durable(sessionId)).toMatchObject({
      revision: 1,
      count: 1,
      steps: 1,
      epochs: 1,
    });

    // The engine published the settled write, so its cache and the row agree: the next
    // write is not a conflict.
    expect((await store.submitAction(sessionId, "bump")).ok).toBe(true);
    expect(await durable(sessionId)).toMatchObject({ revision: 2, count: 2 });

    const scene = await restarted((cold) => cold.getScene(sessionId));
    expect(scene.view).toMatchObject({ kindView: { count: 2 } });
    await refusesStaleWriter(sessionId);
  });

  it("COMMIT acknowledged, host crashed before publishing: durable, and the stale cache is refused", async () => {
    const sessionId = await seeded();
    const crash = crashAfterCommit(faultyHost().persistence);
    const store = storeOver(crash.persistence);

    crash.arm();
    expect(await failure(store.submitAction(sessionId, "bump"))).toMatchObject({
      code: "storage_failure",
    });
    expect(await durable(sessionId)).toMatchObject({
      revision: 1,
      count: 1,
      steps: 1,
      epochs: 1,
    });

    // The surviving host's cache still holds revision 0: its next write is detected, not
    // applied over the committed one.
    expect(await failure(store.submitAction(sessionId, "bump"))).toMatchObject({
      code: "concurrent_modification",
    });
    expect(await durable(sessionId)).toMatchObject({ revision: 1, count: 1 });

    // A restarted host reads the committed revision and goes on from it.
    await restarted(async (cold) => {
      expect((await cold.getScene(sessionId)).view).toMatchObject({
        kindView: { count: 1 },
      });
      expect((await cold.submitAction(sessionId, "bump")).ok).toBe(true);
    });
    expect(await durable(sessionId)).toMatchObject({
      revision: 2,
      count: 2,
      epochs: 1,
    });
    await refusesStaleWriter(sessionId);
  });

  it("an unknown commit another writer overtook is a conflict, not a success", async () => {
    const sessionId = await seeded();
    const faults: Faults = {};
    const { store, counters } = faultyHost(faults);
    await store.getScene(sessionId);

    // Our COMMIT never lands; before the settlement read, a second writer takes revision 1.
    faults.commit = "before-commit";
    faults.beforeRead = async () => {
      // Same action from the same state, at a different time: a different write.
      const rival = storeOver(
        createPostgresPersistence(pool, kinds),
        "2026-12-09T00:00:09.000Z",
      );
      expect((await rival.submitAction(sessionId, "bump")).ok).toBe(true);
    };
    expect(await failure(store.submitAction(sessionId, "bump"))).toMatchObject({
      code: "concurrent_modification",
    });
    expect(counters.writes).toBe(0);

    // Evicted: the retry re-reads the rival's revision and builds on it.
    expect((await store.submitAction(sessionId, "bump")).ok).toBe(true);
    expect(await durable(sessionId)).toMatchObject({ revision: 2, count: 2 });
  });

  it("settles the adapter's own unknown commit by revision and digest", async () => {
    const sessionId = await seeded();
    const counters: SessionPersistenceCounters =
      createSessionPersistenceCounters();
    const faults: Faults = {};
    const persistence = createPostgresPersistence(
      faultyPool(pool, faults),
      kinds,
      counters,
    );
    const writeOf = (
      record: StoredSessionRecord,
      count: number,
    ): StoredSessionRecord => ({
      ...record,
      blob: record.blob.replace(/"count":\d+/, `"count":${count}`),
      revision: record.revision + 1,
      updatedAt: `2026-12-09T00:00:0${count}.000Z`,
    });
    const current = async () => (await persistence.sessions.get(sessionId))!;

    // Landed, reply lost: expected + 1 with a matching digest is our write.
    faults.commit = "reply-lost";
    await persistence.sessions.put(writeOf(await current(), 1));
    expect(counters.writes).toBe(1);
    expect(await durable(sessionId)).toMatchObject({ revision: 1, count: 1 });

    // Not landed, nobody else wrote: still at the expected revision, so the original
    // failure stands and the caller may retry.
    faults.commit = "before-commit";
    const ours = writeOf(await current(), 2);
    expect(await failure(persistence.sessions.put(ours))).toMatchObject({
      message: "connection terminated before COMMIT was sent",
    });
    expect(await durable(sessionId)).toMatchObject({ revision: 1, count: 1 });
    await persistence.sessions.put(ours);
    expect(counters.writes).toBe(2);

    // Not landed, and another writer took expected + 1: a different digest at that
    // revision is a conflict, never counted as ours.
    const base = await current();
    faults.commit = "before-commit";
    faults.beforeRead = async () => {
      await createPostgresPersistence(pool, kinds).sessions.put(
        writeOf(base, 7),
      );
    };
    expect(
      await failure(persistence.sessions.put(writeOf(base, 8))),
    ).toMatchObject({ name: SESSION_PERSISTENCE_CONFLICT });
    expect(counters.writes).toBe(2);
    expect(await durable(sessionId)).toMatchObject({ revision: 3, count: 7 });
  });
});
