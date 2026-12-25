import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  SESSION_PERSISTENCE_CONFLICT,
  type BuiltCampaign,
  type SessionPersistence,
} from "@the-running-dev/game-engine";
import { toPortable } from "@the-running-dev/game-engine/authoring";
import { KINDS } from "../../../shared/campaign-registry.js";
import { createServerDemo } from "../../src/composition.js";
import { gateNewStart, runAdmitted } from "../../src/content/admission.js";
import { epochKeyHash } from "../../src/content/epoch-store.js";
import { createAdmitted, resetContentEpochs } from "../../src/content/reset.js";
import { createPostgresPersistence } from "../../src/persistence.js";

type SessionRecord = NonNullable<
  Awaited<ReturnType<SessionPersistence["sessions"]["get"]>>
>;

export function portableFixture(built: BuiltCampaign) {
  return toPortable(built, {
    title: "D05 benchmark",
    description: "Isolated qualification fixture",
    duration: "",
    contentNotice: "",
    featured: false,
    hidden: true,
  });
}

async function publish(pool: Pool, built: BuiltCampaign) {
  const portable = portableFixture(built);
  const demo = await createServerDemo(pool, {
    load: async () => ({ campaigns: [portable], extensions: [] }),
  });
  const { id, version } = built.campaign;
  assert.equal(
    gateNewStart(demo.runtime, "createSession", id, null, true),
    version,
  );
  return demo;
}

export async function publishFixture(
  pool: Pool,
  built: BuiltCampaign,
  seed: string,
  checkFence: boolean,
) {
  // Synthetic rows can share an ID/version while containing different maps.
  // This pool can only point at the database created by the runner.
  await pool.query("truncate sessions, saves cascade");
  await resetContentEpochs(pool);
  const demo = await publish(pool, built);
  if (!checkFence) return demo;

  const { id, version } = built.campaign;
  const { sessionId } = await createAdmitted(demo, {
    campaignId: id,
    seed,
    audience: "player",
  });
  const fenced = createPostgresPersistence(pool, KINDS);
  const record = await fenced.sessions.get(sessionId);
  assert.ok(record);
  const refusedId = randomUUID();
  await assert.rejects(
    fenced.sessions.put({ ...record, sessionId: refusedId }),
    {
      name: SESSION_PERSISTENCE_CONFLICT,
      message: /does not admit/,
    },
  );
  assert.equal(await fenced.sessions.get(refusedId), undefined);

  const dependency = async (target: string) =>
    (
      await pool.query(
        "select campaign_id, campaign_version from session_epochs where session_id = $1",
        [target],
      )
    ).rows;
  assert.deepEqual(await dependency(refusedId), []);
  assert.deepEqual(await dependency(sessionId), [
    { campaign_id: id, campaign_version: version },
  ]);

  // Insert the marker a stale writer would see after a deletion. Keep its old
  // row in place so the probe can distinguish refusal from a CAS failure.
  const deletionId = randomUUID();
  await pool.query(
    "insert into content_deletions (deletion_id, source_id, state, actor_role) values ($1,$2,'pending','admin')",
    [deletionId, randomUUID()],
  );
  await pool.query(
    "insert into content_deletion_keys (deletion_id, epoch_key_hash) values ($1,$2)",
    [deletionId, epochKeyHash(id, version)],
  );
  await assert.rejects(fenced.sessions.put({ ...record, revision: 1 }), {
    name: SESSION_PERSISTENCE_CONFLICT,
    message: /permanently deleted/,
  });
  assert.deepEqual(await fenced.sessions.get(sessionId), record);
  assert.deepEqual(await dependency(sessionId), [
    { campaign_id: id, campaign_version: version },
  ]);

  // Both attempts would succeed at the same revision with restrictions disabled.
  const control = createPostgresPersistence(pool, KINDS, undefined, {
    fence: false,
  });
  await control.sessions.put({ ...record, sessionId: refusedId });
  await control.sessions.put({ ...record, revision: 1 });
  assert.equal((await control.sessions.get(refusedId))?.revision, 0);
  assert.equal((await control.sessions.get(sessionId))?.revision, 1);

  await pool.query("truncate sessions, saves cascade");
  await resetContentEpochs(pool);
  return publish(pool, built);
}

function uuid(id: string): string {
  const hash = createHash("sha256").update(id).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

type Fixture = Awaited<ReturnType<typeof publishFixture>>;

interface Scenario {
  pool: Pool;
  fixture: Fixture;
  campaignId: string;
  version: string;
  fence: boolean;
}

let scenario: Scenario | undefined;
export function selectScenario(value: Scenario) {
  scenario = value;
}

/** One factory call per probe/warm-up/sample/reference. The publication stays
 * fixed within a scenario while session and save IDs restart from zero. */
export default async function createPersistence(): Promise<SessionPersistence> {
  assert.ok(scenario, "Run this factory via run-fence-on.ts");
  const { pool, fixture, campaignId, version, fence } = scenario;
  await pool.query("truncate sessions, saves cascade");
  const inner = createPostgresPersistence(pool, KINDS, undefined, { fence });
  const saveIds = new Map<string, string>();

  async function put(record: SessionRecord) {
    const mapped = { ...record, sessionId: uuid(record.sessionId) };
    if (record.revision !== 0 || !fence) return inner.sessions.put(mapped);
    const admitted = gateNewStart(
      fixture.runtime,
      "createSession",
      campaignId,
      null,
      await fixture.runtime.check(),
    );
    assert.equal(admitted, version);
    // The engine harness has no host request hook. Scope admission to this
    // scenario's published fixture. The real adapter checks the blob lineage.
    return runAdmitted(
      { kind: "new", campaignId, campaignVersion: admitted, playerId: null },
      () => inner.sessions.put(mapped),
    );
  }

  return {
    sessions: {
      put,
      async get(sessionId) {
        const row = await inner.sessions.get(uuid(sessionId));
        return row && { ...row, sessionId };
      },
      delete: (sessionId, expectedRevision) =>
        inner.sessions.delete(uuid(sessionId), expectedRevision),
    },
    saves: {
      async put(record) {
        const saveId = uuid(record.saveId);
        await inner.saves.put({ ...record, saveId });
        saveIds.set(saveId, record.saveId);
      },
      async get(saveId) {
        const row = await inner.saves.get(uuid(saveId));
        return row && { ...row, saveId };
      },
      async listByProfile(profileId) {
        return (await inner.saves.listByProfile(profileId)).map((row) => ({
          ...row,
          saveId: saveIds.get(row.saveId) ?? row.saveId,
        }));
      },
      delete: (saveId, expectedSavedAt) =>
        inner.saves.delete(uuid(saveId), expectedSavedAt),
    },
  };
}
