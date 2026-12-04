/**
 * Recovery proofs for content epochs (issue #132, engine plan 54 D1.2 and D3 §5.3), against a
 * real Postgres: what a boot does with an epoch that is missing, tampered with or no longer
 * supported; a whole-database backup restored under a fresh host; and the Getting Started
 * `+att` and trusted `+ext` versions across a restart, a withdrawal and a rollback. Issue #134
 * adds the older-release case: a save engine 0.10.0 wrote, on an epoch a newer publication
 * replaced, continued and replayed after a restore into a fresh host.
 * `docs/content-epochs.md` is the operator-facing account of the same behaviour.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, type PoolClient } from "pg";
import {
  epochDigest,
  type EpochForm,
  type PortableCampaign,
} from "@the-running-dev/game-engine";
import type { PortableExtension } from "../../../shared/campaign-extension.js";
import { KINDS } from "../../../shared/campaign-registry.js";
import {
  createServerDemo,
  createServerDemoFromCurrent,
  type ServerDemo,
} from "../composition.js";
import {
  createDiskCampaignSource,
  type CampaignSource,
} from "../campaigns/source.js";
import { createPostgresPersistence } from "../persistence.js";
import { replay, verifyReplay } from "../replay.js";
import { ownedStore } from "../store/ownedStore.js";
import { ContentRefusal } from "./admission.js";
import {
  commitPublication,
  loadCurrent,
  loadPublicationEntries,
} from "./epoch-store.js";
import { resetContentEpochs } from "./reset.js";
import { createContentRuntime, forgetContentRuntime } from "./runtime.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");

/** A save a released engine wrote (v0.10.0, the W104 compatibility sweep's capture), on the
 *  published `bulgaria-bureaucracy@2.0.0` this repository still holds as a fixture. */
const OLDER_SAVE = join(
  repoRoot,
  "engine/src/engine/fixtures/saves/story-graph-active.json",
);
const OLDER_CAMPAIGN = join(
  repoRoot,
  "public/campaigns/bulgaria-bureaucracy.json",
);

const databaseUrl = process.env.DATABASE_URL;
const describeIfDb = databaseUrl ? describe : describe.skip;

function campaign(id: string, version = "1.0.0", endText = "The end.") {
  return {
    formatVersion: 2,
    catalog: {
      title: id,
      description: "d",
      duration: "5 min",
      contentNotice: "none",
      featured: false,
    },
    campaign: {
      id,
      kindId: "story-graph",
      version,
      titleKey: `${id}.title`,
      content: {
        descriptionKey: `${id}.description`,
        variables: {},
        nodes: {
          start: {
            id: "start",
            kind: "choice",
            textKey: `${id}.start.text`,
            choices: [{ id: "go", labelKey: `${id}.start.go`, goto: "end" }],
          },
          end: {
            id: "end",
            kind: "ending",
            textKey: `${id}.end.text`,
            endingId: "end",
          },
        },
        startNodeId: "start",
        achievements: [],
      },
    },
    strings: {
      [`${id}.title`]: id,
      [`${id}.description`]: "d",
      [`${id}.start.text`]: "You are at the start.",
      [`${id}.start.go`]: "Go to the end",
      [`${id}.end.text`]: endText,
    },
  } as unknown as PortableCampaign;
}

function extension(id: string, base: string): PortableExtension {
  return {
    formatVersion: 1,
    id,
    extends: base,
    nodes: {
      [`${id}-aside`]: {
        id: `${id}-aside`,
        kind: "ending",
        textKey: `${id}.aside.text`,
        endingId: `${id}-aside`,
      },
    },
    addChoices: [
      {
        nodeId: "start",
        choice: { id: `${id}-go`, labelKey: `${id}.go`, goto: `${id}-aside` },
      },
    ],
    strings: { [`${id}.aside.text`]: "An aside.", [`${id}.go`]: "Wander off" },
  } as unknown as PortableExtension;
}

function sourceOf(...campaigns: PortableCampaign[]): CampaignSource {
  return { load: async () => ({ campaigns, extensions: [] }) };
}

/** The published Getting Started content (`+att`), plus `a` extended by a trusted `x` (`+ext`). */
function stampedSource(): CampaignSource {
  const disk = createDiskCampaignSource();
  return {
    async load() {
      const loaded = await disk.load();
      return {
        campaigns: [...loaded.campaigns, campaign("a")],
        extensions: [...loaded.extensions, extension("x", "a")],
        attachments: loaded.attachments,
      };
    },
  };
}

/** Every application table: what a whole-database backup covers. The migrations ledger is the
 *  schema, which a fresh host already has; it is not data. */
async function applicationTables(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query<{ table_name: string }>(
    `select table_name from information_schema.tables
      where table_schema = 'public' and table_type = 'BASE TABLE'
        and table_name <> 'pgmigrations'
      order by table_name`,
  );
  return rows.map((row) => row.table_name);
}

describeIfDb("content epoch recovery (Postgres)", () => {
  let pool: Pool;
  let owner: string;

  beforeAll(() => {
    pool = new Pool({ connectionString: databaseUrl });
  });

  afterAll(async () => {
    await pool.query("drop schema if exists backup132 cascade");
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query(
      "truncate badges, achievements, auth_sessions, saves, sessions, players restart identity cascade",
    );
    await resetContentEpochs(pool);
    owner = randomUUID();
    await pool.query(
      "insert into players (player_id, kind) values ($1, 'guest')",
      [owner],
    );
  });

  const as = (demo: ServerDemo) => ownedStore(demo.store, pool, owner, demo);

  async function refusal(promise: Promise<unknown>) {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ContentRefusal);
    return (error as ContentRefusal).code;
  }

  async function start(demo: ServerDemo, campaignId: string) {
    const { sessionId } = await as(demo).createSession({
      campaignId,
      audience: "player",
      profileId: owner,
    });
    return sessionId;
  }

  /** Takes the first available action, proving the session still resolves and advances. */
  async function play(demo: ServerDemo, sessionId: string) {
    const scene = await as(demo).getScene(sessionId);
    const action = scene.actions.find((a) => a.available);
    expect(action).toBeDefined();
    const result = await as(demo).submitAction(sessionId, action!.id);
    expect(result.ok).toBe(true);
  }

  async function editEpoch(
    campaignId: string,
    edit: (form: EpochForm) => { form: EpochForm; digest?: string },
  ) {
    const { rows } = await pool.query<{ epoch: EpochForm; digest: string }>(
      "select epoch, digest from content_epochs where campaign_id = $1",
      [campaignId],
    );
    const { form, digest } = edit(structuredClone(rows[0]!.epoch));
    await pool.query(
      "update content_epochs set epoch = $2, digest = $3 where campaign_id = $1",
      [campaignId, JSON.stringify(form), digest ?? rows[0]!.digest],
    );
  }

  /** A fresh host: the next process builds its runtime from the database alone. */
  async function restart(): Promise<ServerDemo> {
    forgetContentRuntime(pool);
    return createServerDemoFromCurrent(pool);
  }

  /** Runs `body` on one client with foreign keys and triggers off, the state a partial or
   *  constraint-free restore leaves behind. */
  async function withoutConstraints(
    body: (client: PoolClient) => Promise<void>,
  ) {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      await body(client);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  /** A whole-database backup: every application table copied, in one go, to `backup132`. */
  async function takeBackup() {
    const tables = await applicationTables(pool);
    await pool.query("drop schema if exists backup132 cascade");
    await pool.query("create schema backup132");
    for (const table of tables)
      await pool.query(
        `create table backup132."${table}" as table public."${table}"`,
      );
  }

  /** Restores `takeBackup`'s copy over every table, identity sequences carried over. */
  async function restoreBackup() {
    const tables = await applicationTables(pool);
    await withoutConstraints(async (client) => {
      await client.query(
        `truncate ${tables.map((t) => `public."${t}"`).join(", ")} restart identity`,
      );
      for (const table of tables) {
        const { rows } = await client.query<{ column_name: string }>(
          `select column_name from information_schema.columns
            where table_schema = 'public' and table_name = $1 and is_generated = 'NEVER'
            order by ordinal_position`,
          [table],
        );
        const columns = rows.map((row) => `"${row.column_name}"`).join(", ");
        await client.query(
          `insert into public."${table}" (${columns}) overriding system value
             select ${columns} from backup132."${table}"`,
        );
        const identity = await client.query<{ column_name: string }>(
          `select column_name from information_schema.columns
            where table_schema = 'public' and table_name = $1 and is_identity = 'YES'`,
          [table],
        );
        for (const { column_name } of identity.rows)
          await client.query(
            `select setval(pg_get_serial_sequence($1, $2),
                           coalesce((select max("${column_name}") from public."${table}"), 0) + 1,
                           false)`,
            [`public."${table}"`, column_name],
          );
      }
    });
    await pool.query("drop schema backup132 cascade");
  }

  describe("a boot over a damaged epoch", () => {
    it("refuses to start when a held epoch no longer matches its digest", async () => {
      await createServerDemo(pool, sourceOf(campaign("a"), campaign("b")));
      await editEpoch("a", (form) => {
        (form.strings as Record<string, string>)["a.end.text"] = "Edited.";
        return { form };
      });

      forgetContentRuntime(pool);
      await expect(createContentRuntime(pool).ready()).rejects.toThrow(
        /content epoch "a" version "1\.0\.0" failed its integrity check: invalid_state/,
      );
      await expect(restart()).rejects.toThrow(/failed its integrity check/);
    });

    it("refuses to start when the current publication names an epoch the database lost", async () => {
      await createServerDemo(pool, sourceOf(campaign("a"), campaign("b")));
      // Intact, the schema refuses the loss outright.
      await expect(
        pool.query("delete from content_epochs where campaign_id = 'a'"),
      ).rejects.toMatchObject({ code: "23503" });
      await withoutConstraints(async (client) => {
        await client.query(
          "delete from content_epochs where campaign_id = 'a'",
        );
      });

      await expect(restart()).rejects.toThrow(
        /names campaign "a" version "1\.0\.0", which content_epochs does not hold/,
      );
    });

    it("boots without an unsupported epoch, withholding it and refusing only its sessions", async () => {
      const before = await createServerDemo(
        pool,
        sourceOf(campaign("a"), campaign("b")),
      );
      const onA = await start(before, "a");
      const onB = await start(before, "b");
      await editEpoch("a", (form) => {
        const edited = {
          ...form,
          campaign: { ...form.campaign, kindId: "retired-kind" },
        } as unknown as EpochForm;
        return { form: edited, digest: epochDigest(edited) };
      });

      const demo = await restart();
      const result = demo.runtime.unsupported("a", "1.0.0");
      expect(result).toMatchObject({
        outcome: "unsupported",
        rejectedBy: { kindId: "retired-kind" },
        publishedBy: { kindId: "story-graph" },
        warning: {
          code: "epoch_unsupported",
          details: {
            campaignId: "a",
            campaignVersion: "1.0.0",
            potentialRegression: false,
          },
        },
      });
      const view = demo.runtime.view()!;
      expect(view.entries.map((e) => e.campaignId)).toEqual(["b"]);
      expect(view.withheld.map((e) => e.campaignId)).toEqual(["a"]);

      expect(await refusal(start(demo, "a"))).toBe(
        "campaign_version_unsupported",
      );
      expect(await refusal(as(demo).getScene(onA))).toBe(
        "campaign_version_unsupported",
      );
      await play(demo, onB);
    });
  });

  it("restores a whole-database backup into a fresh host that keeps identity, play and replay", async () => {
    const original = await createServerDemo(pool, sourceOf(campaign("a")));
    const sessionId = await start(original, "a");
    const save = await as(original).saveGame(sessionId);
    const backedUp = await loadCurrent(pool);
    expect(backedUp.publicationId).not.toBeNull();

    await takeBackup();

    // Life after the backup: a new version, and play on the old session.
    const later = await createServerDemo(
      pool,
      sourceOf(campaign("a", "2.0.0", "Later.")),
    );
    await play(later, sessionId);
    const ahead = await loadCurrent(pool);
    expect(ahead.stateSeq).toBeGreaterThan(backedUp.stateSeq);
    const restored: boolean[] = [];
    later.runtime.onRestore(() => restored.push(true));

    // Restore: every table back to the backup.
    await restoreBackup();

    // A process still running across the restore sees the head move backwards and closes.
    expect(await later.runtime.check()).toBe(false);
    expect(restored).toEqual([true]);
    expect(await later.runtime.check()).toBe(false);
    await later.runtime.release();
    expect(await later.runtime.check()).toBe(true);
    expect(later.runtime.view()!.publicationId).toBe(backedUp.publicationId);

    // A fresh host boots on exactly what was backed up.
    const fresh = await restart();
    const view = fresh.runtime.view()!;
    expect(view.publicationId).toBe(backedUp.publicationId);
    expect(view.stateSeq).toBe(backedUp.stateSeq);
    expect(
      view.entries.map((e) => [
        e.campaignId,
        e.campaignVersion,
        e.epoch.stored.digest,
      ]),
    ).toEqual(
      backedUp.entries.map((e) => [e.campaignId, e.campaignVersion, e.digest]),
    );

    // The session is back at its backed-up revision on its own version, and plays on.
    const scene = await as(fresh).getScene(sessionId);
    expect(scene.actions.some((a) => a.available)).toBe(true);
    await play(fresh, sessionId);
    expect((await as(fresh).loadGame(save.saveId)).sessionId).toBeDefined();
    expect((await as(fresh).branchSession(sessionId, 0)).sessionId).not.toBe(
      sessionId,
    );

    // And the restored head accepts the next publication, on a sequence that did not collide.
    await createServerDemo(pool, sourceOf(campaign("a", "3.0.0", "After.")));
    const next = await loadCurrent(pool);
    expect(next.publicationId).not.toBe(backedUp.publicationId);
    expect(next.stateSeq).toBe(backedUp.stateSeq + 1);
  });

  it("keeps the +att and +ext versions across a restart, a withdrawal and a rollback", async () => {
    const first = await createServerDemo(pool, stampedSource());
    const stamped = new Map(
      first.runtime
        .view()!
        .entries.map((e) => [e.campaignId, e.campaignVersion]),
    );
    expect(stamped.get("getting-started")).toMatch(/\+att\.[0-9a-f]{12}$/);
    expect(stamped.get("a")).toMatch(/^1\.0\.0\+ext\.[0-9a-f]{12}$/);
    const onGettingStarted = await start(first, "getting-started");
    const onA = await start(first, "a");
    const published = (await loadCurrent(pool)).publicationId!;

    // A restart serves the same stamped versions without reading any source.
    const restarted = await restart();
    expect(
      new Map(
        restarted.runtime
          .view()!
          .entries.map((e) => [e.campaignId, e.campaignVersion]),
      ),
    ).toEqual(stamped);
    await play(restarted, onGettingStarted);

    // Withdrawn: neither is offered, but their sessions continue on what they recorded.
    const withdrawn = await createServerDemo(pool, sourceOf(campaign("b")));
    expect(withdrawn.runtime.view()!.entries.map((e) => e.campaignId)).toEqual([
      "b",
    ]);
    expect(await refusal(start(withdrawn, "a"))).toBe("unknown_campaign");
    await play(withdrawn, onA);

    // Rollback is a publication of the earlier entries, onto the epochs already held.
    const head = await loadCurrent(pool);
    const rolledBack = await commitPublication(pool, {
      parent: head.publicationId,
      reason: "rollback",
      createdBy: "test",
      epochs: [],
      entries: (await loadPublicationEntries(pool, published))!,
    });
    expect(rolledBack.ok).toBe(true);

    // The running process catches up; a restarted one boots onto the same thing.
    expect(await withdrawn.runtime.check()).toBe(true);
    for (const demo of [withdrawn, await restart()]) {
      expect(
        new Map(
          demo.runtime
            .view()!
            .entries.map((e) => [e.campaignId, e.campaignVersion]),
        ),
      ).toEqual(stamped);
      expect(await as(demo).getScene(onGettingStarted)).toBeDefined();
    }
    const again = await restart();
    const fresh = await start(again, "a");
    const { rows } = await pool.query<{ campaign_version: string }>(
      "select campaign_version from sessions where session_id = $1",
      [fresh],
    );
    expect(rows[0]!.campaign_version).toBe(stamped.get("a"));
  });

  it("continues an older release's save on its own epoch after a newer publication and a restore into a fresh host (#134)", async () => {
    const blob = (await readFile(OLDER_SAVE, "utf8")).trim();
    const written = JSON.parse(blob) as {
      engineVersion: string;
      campaignId: string;
      campaignVersion: string;
      replayCompatible: boolean;
      state: {
        gameId: string;
        seed: string;
        kindState: Record<string, unknown>;
        actionLog: { actionId: string }[];
      };
    };
    expect(written.engineVersion).toBe("0.10.0");
    expect(written.replayCompatible).toBe(true);
    const older = JSON.parse(
      await readFile(OLDER_CAMPAIGN, "utf8"),
    ) as PortableCampaign;
    expect([older.campaign.id, older.campaign.version]).toEqual([
      written.campaignId,
      written.campaignVersion,
    ]);
    const titleKey = older.campaign.titleKey;
    const newer = {
      ...older,
      campaign: { ...older.campaign, version: "2.1.0" },
      strings: {
        ...older.strings,
        [titleKey]: `${older.strings[titleKey]} (revised)`,
      },
    } as PortableCampaign;

    // The older epoch is published and the older save is stored on it, as that release wrote it.
    await createServerDemo(pool, sourceOf(older));
    const saveId = randomUUID();
    await createPostgresPersistence(pool, KINDS).saves.put({
      saveId,
      campaignId: written.campaignId,
      blob,
      savedAt: "2026-09-06T00:00:00.000Z",
      savedAtSeq: 0,
      audience: "player",
      profileId: owner,
    });
    const pinned = await pool.query<{
      campaign_id: string;
      campaign_version: string;
    }>(
      "select campaign_id, campaign_version from save_epochs where save_id = $1",
      [saveId],
    );
    expect(pinned.rows).toEqual([
      { campaign_id: "bulgaria-bureaucracy", campaign_version: "2.0.0" },
    ]);

    // A newer epoch is published, and the whole database is backed up.
    await createServerDemo(pool, sourceOf(newer));
    const epochs = async () =>
      (
        await pool.query<{
          campaign_version: string;
          digest: string;
          epoch: EpochForm;
        }>(
          `select campaign_version, digest, epoch from content_epochs
            where campaign_id = 'bulgaria-bureaucracy' order by campaign_version`,
        )
      ).rows;
    const backedUpEpochs = await epochs();
    expect(backedUpEpochs.map((e) => e.campaign_version)).toEqual([
      "2.0.0",
      "2.1.0",
    ]);
    const backedUp = await loadCurrent(pool);
    await takeBackup();

    // After the backup the save is loaded and played on, then everything is restored.
    const later = await restart();
    const lost = await as(later).loadGame(saveId);
    await play(later, lost.sessionId);
    await restoreBackup();

    // A fresh host, no warm cache, boots on the restored archive: the newer epoch is current,
    // the older one is held, and both carry the digests they were backed up with.
    const fresh = await restart();
    const view = fresh.runtime.view()!;
    expect(view.publicationId).toBe(backedUp.publicationId);
    expect(view.stateSeq).toBe(backedUp.stateSeq);
    expect(
      view.entries
        .filter((e) => e.campaignId === "bulgaria-bureaucracy")
        .map((e) => [e.campaignVersion, e.epoch.stored.digest]),
    ).toEqual([["2.1.0", backedUpEpochs[1]!.digest]]);
    const restoredEpochs = await epochs();
    expect(restoredEpochs.map((e) => [e.campaign_version, e.digest])).toEqual(
      backedUpEpochs.map((e) => [e.campaign_version, e.digest]),
    );
    for (const epoch of restoredEpochs)
      expect(epochDigest(epoch.epoch)).toBe(epoch.digest);
    expect(
      (
        await pool.query("select 1 from sessions where session_id = $1", [
          lost.sessionId,
        ])
      ).rowCount,
    ).toBe(0);

    // The older save loads on its own epoch, unmigrated, with every gameplay fact it was saved with.
    const { sessionId } = await as(fresh).loadGame(saveId);
    const persistence = createPostgresPersistence(pool, KINDS);
    const loaded = (await persistence.sessions.get(sessionId))!;
    expect(loaded.replayCompatible).toBe(true);
    const atLoad = fresh.engine.deserialize(loaded.blob).value!;
    expect(atLoad.campaignVersion).toBe("2.0.0");
    expect(atLoad.gameId).toBe(written.state.gameId);
    expect(atLoad.seed).toBe(written.state.seed);
    expect(atLoad.kindState).toEqual(written.state.kindState);
    expect(atLoad.actionLog).toEqual(written.state.actionLog);

    // It continues through an accepted action, still on that epoch and still replayable.
    await play(fresh, sessionId);
    const continued = (await persistence.sessions.get(sessionId))!;
    expect(continued.replayCompatible).toBe(true);
    const after = fresh.engine.deserialize(continued.blob).value!;
    expect(after.campaignVersion).toBe("2.0.0");
    expect(after.actionLog).toHaveLength(written.state.actionLog.length + 1);
    expect((after.kindState as { turn: number }).turn).toBe(
      (written.state.kindState as { turn: number }).turn + 1,
    );

    // Historical replay rebuilds the whole lineage from the epoch it started on, byte for byte.
    const replayed = replay(
      fresh.engine,
      fresh.createReplayEngine,
      continued.blob,
    );
    expect(replayed.steps.map((step) => step.actionId)).toEqual(
      (after.actionLog as { actionId: string }[]).map((l) => l.actionId),
    );
    expect(
      verifyReplay(
        fresh.engine,
        fresh.createReplayEngine,
        continued.blob,
        continued.replayCompatible,
      ),
    ).toEqual({ ok: true });
  });
});
