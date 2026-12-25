/**
 * `SessionPersistence` over Postgres — the same five-method port
 * `localPersistence()` fills with `localStorage` in the browser
 * (`src/play/composition.ts`), so `createInMemorySessionStore` (which treats persistence
 * as a write-through cache, reading on miss) needs no changes to run against this.
 */
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  SESSION_PERSISTENCE_CONFLICT,
  type KindRegistry,
  type SessionCheckpoint,
  type SessionInitialization,
  type SessionPersistence,
  type StoredSaveRecord,
  type StoredSessionRecord,
} from "@the-running-dev/game-engine";
import {
  admits,
  dependenciesOf,
  lineageOf,
  recordDependencies,
  undeleted,
} from "./content/admission.js";

/**
 * Reads the four columns `/api/progress` (routes/progress.ts) queries across every
 * session without deserializing each blob through the engine -- `blob` is
 * `canonicalStringify(GameState)` (002_sessions_and_saves.sql), so `campaignId`,
 * `status`, and `actionLog.length` sit at fixed top-level paths. `endingId` is the one
 * field that isn't: it's the kind's own `outcome(kindState)`
 * (core/kernel/types.ts's "cross-version-stable terminal identity"), so it takes the
 * registry to resolve which kind owns this session and calls through to it. Only
 * `storyGraphKind`'s outcome shape (`{endingId}`) is recognized here -- a future kind
 * with a differently-shaped outcome simply reports no ending, rather than this code
 * guessing at its fields.
 */
function deriveProgressColumns(
  kinds: KindRegistry,
  blob: string,
): {
  campaignId: string;
  status: string;
  stepCount: number;
  endingId: string | null;
} {
  const state = JSON.parse(blob) as {
    campaignId: string;
    status: string;
    kindId: string;
    kindState: unknown;
    actionLog: unknown[];
  };
  const stepCount = Array.isArray(state.actionLog) ? state.actionLog.length : 0;

  let endingId: string | null = null;
  if (state.status === "ended") {
    const kind = kinds[state.kindId as keyof KindRegistry];
    const outcome = kind?.outcome(state.kindState);
    if (
      outcome !== null &&
      typeof outcome === "object" &&
      "endingId" in outcome &&
      typeof (outcome as { endingId: unknown }).endingId === "string"
    ) {
      endingId = (outcome as { endingId: string }).endingId;
    }
  }

  return {
    campaignId: state.campaignId,
    status: state.status,
    stepCount,
    endingId,
  };
}

function toSessionRecord(row: {
  session_id: string;
  blob: string;
  audience: string;
  attempt_counter: number;
  revision: number;
  replay_compatible: boolean;
  profile_id: string | null;
  initialization: SessionInitialization | null;
  checkpoints: SessionCheckpoint[] | null;
  created_at: string;
  updated_at: string;
}): StoredSessionRecord {
  return {
    sessionId: row.session_id,
    blob: row.blob,
    audience: row.audience as StoredSessionRecord["audience"],
    attemptCounter: row.attempt_counter,
    revision: row.revision,
    replayCompatible: row.replay_compatible,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.profile_id ? { profileId: row.profile_id } : {}),
    ...(row.initialization === null
      ? {}
      : { initialization: row.initialization }),
    ...(row.checkpoints === null ? {} : { checkpoints: row.checkpoints }),
  };
}

function toSaveRecord(row: {
  save_id: string;
  campaign_id: string;
  blob: string;
  saved_at: string;
  saved_at_seq: number;
  audience: string;
  profile_id: string | null;
  initialization: SessionInitialization | null;
}): StoredSaveRecord {
  return {
    saveId: row.save_id,
    campaignId: row.campaign_id,
    blob: row.blob,
    savedAt: row.saved_at,
    savedAtSeq: row.saved_at_seq,
    audience: row.audience as StoredSaveRecord["audience"],
    ...(row.profile_id ? { profileId: row.profile_id } : {}),
    ...(row.initialization === null
      ? {}
      : { initialization: row.initialization }),
  };
}

/** Last, largest and summed UTF-8 size of the session blobs one direction has carried. */
export interface BlobBytes {
  last: number;
  max: number;
  total: number;
}

/**
 * What the session half of this adapter has done since the process started -- the only view
 * an operator has of the engine store's in-process cache, which reports nothing about itself
 * (engine `design/90-decisions.md`'s register, "The session store reports nothing about its
 * own memory").
 *
 * `cacheMisses` is every `sessions.get`: `createInMemorySessionStore` reads persistence only
 * when a session is not cached, so a rising count under steady traffic means
 * `sessionCacheLimit` is evicting sessions that are still being played. A miss for an id that
 * does not exist counts too -- the store asked. `writes` is accepted `sessions.put` calls; a
 * lost compare-and-swap is not one.
 *
 * Process-wide, not per adapter: `app.ts` creates one and hands it to every
 * `createServerDemo`, because a content refresh builds a new adapter each time and the
 * counts would otherwise reset with it.
 */
export interface SessionPersistenceCounters {
  cacheMisses: number;
  writes: number;
  readBlobBytes: BlobBytes;
  writtenBlobBytes: BlobBytes;
}

export function createSessionPersistenceCounters(): SessionPersistenceCounters {
  return {
    cacheMisses: 0,
    writes: 0,
    readBlobBytes: { last: 0, max: 0, total: 0 },
    writtenBlobBytes: { last: 0, max: 0, total: 0 },
  };
}

function recordBlob(bytes: BlobBytes, blob: string): void {
  const size = Buffer.byteLength(blob, "utf8");
  bytes.last = size;
  bytes.max = Math.max(bytes.max, size);
  bytes.total += size;
}

export interface PostgresPersistenceOptions {
  /**
   * Fence every session and save write (engine plan 54): a revision-0 session against the
   * current publication (D4 §2), refused unless a gate admitted it and the publication still
   * does; every write against deletion (D3 §5.2), refused when an epoch it depends on, or the
   * holder itself, was deleted. Refusals are `SESSION_PERSISTENCE_CONFLICT`. Each fenced write
   * also replaces the holder's dependency rows. On by default; off only for tests writing
   * fixture rows directly, which then record no dependencies either.
   */
  readonly fence?: boolean;
}

function conflictError(message: string): Error {
  const conflict = new Error(message);
  conflict.name = SESSION_PERSISTENCE_CONFLICT;
  return conflict;
}

/** JSON with every object's keys sorted, so a `jsonb` column's reordered keys compare equal. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/** Digest of every column a session write sets, picked explicitly: the engine's record may
 *  carry fields this adapter does not store. */
function sessionDigest(record: StoredSessionRecord): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        sessionId: record.sessionId,
        blob: record.blob,
        audience: record.audience,
        attemptCounter: record.attemptCounter,
        revision: record.revision,
        replayCompatible: record.replayCompatible,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        profileId: record.profileId,
        initialization: record.initialization,
        checkpoints: record.checkpoints,
      }),
    )
    .digest("hex");
}

export function createPostgresPersistence(
  pool: Pool,
  kinds: KindRegistry,
  counters: SessionPersistenceCounters = createSessionPersistenceCounters(),
  options: PostgresPersistenceOptions = {},
): SessionPersistence {
  const fence = options.fence ?? true;

  /** Runs `write` on its own transaction, fenced first. A new session is the one write that
   *  names an epoch it did not already hold, so only it is checked against the publication;
   *  every write is checked against deletion, and records what it depends on if it landed. */
  async function fenced(
    holder:
      | { readonly table: "session_epochs"; readonly sessionId: string }
      | { readonly table: "save_epochs"; readonly saveId: string },
    blob: string,
    fresh: boolean,
    write: (client: PoolClient) => Promise<number | null>,
  ): Promise<number | null> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const dependencies = dependenciesOf(blob);
      if (fresh && !(await admits(client, lineageOf(blob))))
        throw conflictError(
          "session store: the current content publication does not admit this session",
        );
      if (!(await undeleted(client, dependencies)))
        throw conflictError(
          "session store: a campaign version this write depends on was permanently deleted",
        );
      const tombstone =
        holder.table === "session_epochs"
          ? await client.query(
              "select 1 from session_tombstones where session_id = $1",
              [holder.sessionId],
            )
          : await client.query(
              "select 1 from save_tombstones where save_id = $1",
              [holder.saveId],
            );
      if (tombstone.rowCount !== 0)
        throw conflictError(
          "session store: this record was permanently deleted with its content",
        );
      const rowCount = await write(client);
      if (rowCount !== 0)
        await recordDependencies(client, holder, dependencies);
      await client.query("commit");
      return rowCount;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async function readSession(
    sessionId: string,
  ): Promise<StoredSessionRecord | undefined> {
    const { rows } = await pool.query(
      `select session_id, blob, audience, attempt_counter, revision, replay_compatible, profile_id, initialization, checkpoints, created_at, updated_at
       from sessions where session_id = $1`,
      [sessionId],
    );
    return rows[0] ? toSessionRecord(rows[0]) : undefined;
  }

  /**
   * Settles a session write that failed without a verdict (GameEngine register, "Durable
   * adapter recovery is unproven"). A dropped connection between `COMMIT` and its reply
   * leaves the caller not knowing whether the row moved, so this re-reads it:
   *
   * - at `record.revision` (the expected revision + 1) with the same digest: the write landed,
   *   so it is reported as accepted and the engine publishes it;
   * - at the expected revision, or absent for a new session: it did not land, so the original
   *   error stands, the engine reports `storage_failure` and keeps its cache, and a retry is
   *   safe -- the retry is the same compare-and-swap, so a commit that lands late cannot be
   *   applied twice;
   * - anything else -- another writer took the revision, or the row is gone: a conflict, so
   *   the engine evicts its cached record and the next call re-reads this row.
   *
   * If the re-read fails too, the original error stands; the next compare-and-swap decides.
   */
  async function settle(
    record: StoredSessionRecord,
    failure: unknown,
  ): Promise<void> {
    const stored = await readSession(record.sessionId).catch(() => {
      throw failure;
    });
    if (
      stored?.revision === record.revision &&
      sessionDigest(stored) === sessionDigest(record)
    )
      return;
    if (
      stored === undefined
        ? record.revision === 0
        : stored.revision === record.revision - 1
    )
      throw failure;
    throw conflictError(
      `session store: write for session "${record.sessionId}" at revision ${record.revision} failed and another write holds the row`,
    );
  }

  return {
    sessions: {
      async get(sessionId) {
        counters.cacheMisses += 1;
        const record = await readSession(sessionId);
        if (record) recordBlob(counters.readBlobBytes, record.blob);
        return record;
      },
      /**
       * Compare-and-swap on `revision` (engine `StoredSessionRecord.revision`, 04-core §7.2):
       * `0` when first written, `+1` on every accepted write, never moved by a rejection or a
       * preview. `attempt_counter` is not a version -- a rejected submission advances it
       * without a write, so comparing it refused the next valid action after any rejection.
       * `on conflict … do update … where` is the optimistic-lock shape: a real insert (new
       * id) is unaffected by the `where`, a sequential update matches it and applies, and a
       * write that lost the race -- two tabs, or two store instances behind a second replica,
       * both starting from the same revision -- matches nothing (0 rows affected).
       *
       * That loss throws an error branded `SESSION_PERSISTENCE_CONFLICT`, the one failure the
       * engine lets a host classify: it reports `concurrent_modification` (409) instead of
       * `storage_failure`, and evicts its stale cached record so a retry re-reads this row.
       */
      async put(record) {
        const progress = deriveProgressColumns(kinds, record.blob);
        const query = (db: Pool | PoolClient) =>
          db.query(
            `insert into sessions (session_id, blob, audience, attempt_counter, revision, replay_compatible, profile_id, created_at, updated_at, campaign_id, status, ending_id, step_count, initialization, checkpoints)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           on conflict (session_id) do update set
             blob = excluded.blob,
             audience = excluded.audience,
             attempt_counter = excluded.attempt_counter,
             revision = excluded.revision,
             replay_compatible = excluded.replay_compatible,
             profile_id = excluded.profile_id,
             initialization = excluded.initialization,
             checkpoints = excluded.checkpoints,
             updated_at = excluded.updated_at,
             campaign_id = excluded.campaign_id,
             status = excluded.status,
             ending_id = excluded.ending_id,
             step_count = excluded.step_count
           where sessions.revision = excluded.revision - 1`,
            [
              record.sessionId,
              record.blob,
              record.audience,
              record.attemptCounter,
              record.revision,
              record.replayCompatible,
              record.profileId ?? null,
              record.createdAt,
              record.updatedAt,
              progress.campaignId,
              progress.status,
              progress.endingId,
              progress.stepCount,
              record.initialization === undefined
                ? null
                : JSON.stringify(record.initialization),
              record.checkpoints === undefined
                ? null
                : JSON.stringify(record.checkpoints),
            ],
          );
        let rowCount: number | null;
        try {
          rowCount = fence
            ? await fenced(
                { table: "session_epochs", sessionId: record.sessionId },
                record.blob,
                record.revision === 0,
                async (client) => (await query(client)).rowCount,
              )
            : (await query(pool)).rowCount;
        } catch (error) {
          if (
            error instanceof Error &&
            error.name === SESSION_PERSISTENCE_CONFLICT
          )
            throw error;
          await settle(record, error);
          rowCount = 1;
        }
        if (rowCount === 0)
          throw conflictError(
            `session store: concurrent write conflict for session "${record.sessionId}" at revision ${record.revision}`,
          );
        counters.writes += 1;
        recordBlob(counters.writtenBlobBytes, record.blob);
      },
      /** §7.4: conditional on `revision`. A record that is gone or has moved on refuses with
       *  the conflict brand; its `session_epochs` rows go with it (`on delete cascade`). */
      async delete(sessionId, expectedRevision) {
        const { rowCount } = await pool.query(
          `delete from sessions where session_id = $1 and revision = $2`,
          [sessionId, expectedRevision],
        );
        if (rowCount === 0)
          throw conflictError(
            `session store: session "${sessionId}" is gone or no longer at revision ${expectedRevision}`,
          );
      },
    },
    saves: {
      async get(saveId) {
        const { rows } = await pool.query(
          `select save_id, campaign_id, blob, saved_at, saved_at_seq, audience, profile_id, initialization
           from saves where save_id = $1`,
          [saveId],
        );
        return rows[0] ? toSaveRecord(rows[0]) : undefined;
      },
      async put(record) {
        const query = (db: Pool | PoolClient) =>
          db.query(
            `insert into saves (save_id, campaign_id, blob, saved_at, saved_at_seq, audience, profile_id, initialization)
           values ($1, $2, $3, $4, $5, $6, $7, $8)
           on conflict (save_id) do update set
             campaign_id = excluded.campaign_id,
             blob = excluded.blob,
             saved_at = excluded.saved_at,
             saved_at_seq = excluded.saved_at_seq,
             audience = excluded.audience,
             profile_id = excluded.profile_id,
             initialization = excluded.initialization`,
            [
              record.saveId,
              record.campaignId,
              record.blob,
              record.savedAt,
              record.savedAtSeq,
              record.audience,
              record.profileId ?? null,
              record.initialization === undefined
                ? null
                : JSON.stringify(record.initialization),
            ],
          );
        if (fence)
          await fenced(
            { table: "save_epochs", saveId: record.saveId },
            record.blob,
            false,
            async (client) => (await query(client)).rowCount,
          );
        else await query(pool);
      },
      /** §7.4: conditional -- only when `saved_at` still matches what the caller last read,
       *  the same optimistic-lock shape `sessions.put`'s `revision` compare-and-swap
       *  uses. 0 rows affected (already deleted, or raced by another write) is silent here,
       *  same as it always was for this method -- the engine's own `deleteSave` is what
       *  turns that into `concurrent_modification` for the caller, by re-reading the save
       *  first and comparing `expectedSavedAt` before ever calling this. */
      async delete(saveId, expectedSavedAt) {
        await pool.query(
          `delete from saves where save_id = $1 and saved_at = $2`,
          [saveId, expectedSavedAt],
        );
      },
      /** §7.4. Every record this adapter holds for one profile -- the engine's own
       *  `listSaves` does the `savedAt` descending / `saveId` ascending sort, so this
       *  returns rows in any order. */
      async listByProfile(profileId) {
        const { rows } = await pool.query(
          `select save_id, campaign_id, blob, saved_at, saved_at_seq, audience, profile_id, initialization
           from saves where profile_id = $1`,
          [profileId],
        );
        return rows.map(toSaveRecord);
      },
    },
  };
}

/** The per-player resume query the `SessionStore` contract deliberately has no operation
 *  for (04-core.md §7's ten operations are session-id-keyed, not player-keyed) — the same
 *  gap `campaignSaveIndexKey` fills client-side in `localPersistence()`. Most recent save
 *  per campaign, newest first. */
export async function listSavesForPlayer(
  pool: Pool,
  profileId: string,
): Promise<{ saveId: string; campaignId: string; savedAtSeq: number }[]> {
  const { rows } = await pool.query(
    `select distinct on (campaign_id) save_id, campaign_id, saved_at_seq
     from saves
     where profile_id = $1
     order by campaign_id, saved_at_seq desc`,
    [profileId],
  );
  return rows.map((row) => ({
    saveId: row.save_id as string,
    campaignId: row.campaign_id as string,
    savedAtSeq: row.saved_at_seq as number,
  }));
}

/**
 * Ownership check backing the authorization `preHandler` — the store itself has no
 * concept of a caller (`getScene(sessionId)` would succeed for anyone holding the id), so
 * this is the server's own gate, run before any store delegation.
 *
 * Returns `undefined` for a row that does not exist at all, distinct from `null` for a
 * row that exists but carries no `profile_id` — the caller (`store/ownedStore.ts`) needs
 * to tell those apart: a missing row may still carry a tombstone its owner is answered by,
 * while a row with no owner is answered exactly as an id never issued (#86).
 */
export async function sessionOwner(
  pool: Pool,
  sessionId: string,
): Promise<string | null | undefined> {
  const { rows } = await pool.query(
    `select profile_id from sessions where session_id = $1`,
    [sessionId],
  );
  return rows[0] ? (rows[0].profile_id ?? null) : undefined;
}

/** A session's campaign id, or `undefined` if the session doesn't exist -- `store/ownedStore.ts`'s
 *  `getStrings` override reads this to know which campaign's strings a session may see,
 *  since the engine's own `getStrings` has no per-campaign partition to narrow by. */
export async function sessionCampaignId(
  pool: Pool,
  sessionId: string,
): Promise<string | undefined> {
  const { rows } = await pool.query(
    `select campaign_id from sessions where session_id = $1`,
    [sessionId],
  );
  return rows[0]?.campaign_id as string | undefined;
}

/** What a stored session or save is on, for the content gate: owner, campaign, the version it
 *  is on now, and -- only when asked, since it can be large -- the blob, whose log names every
 *  version it has been on. `undefined` when no such row exists. */
export async function storedContentRow(
  pool: Pool,
  table: "sessions" | "saves",
  id: string,
  withBlob = false,
): Promise<
  | {
      profileId: string | null;
      campaignId: string;
      campaignVersion: string | null;
      blob?: string;
    }
  | undefined
> {
  const key = table === "sessions" ? "session_id" : "save_id";
  const { rows } = await pool.query(
    `select profile_id, campaign_id, campaign_version${withBlob ? ", blob" : ""}
       from ${table} where ${key} = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) return undefined;
  return {
    profileId: (row.profile_id as string | null) ?? null,
    campaignId: row.campaign_id as string,
    campaignVersion: (row.campaign_version as string | null) ?? null,
    ...(withBlob ? { blob: row.blob as string } : {}),
  };
}

export async function saveOwner(
  pool: Pool,
  saveId: string,
): Promise<string | null | undefined> {
  const { rows } = await pool.query(
    `select profile_id from saves where save_id = $1`,
    [saveId],
  );
  return rows[0] ? (rows[0].profile_id ?? null) : undefined;
}
