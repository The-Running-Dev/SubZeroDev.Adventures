import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import type { Pool } from "pg";
import { digestPortableCampaign } from "@the-running-dev/game-engine";
import { main as bench } from "../../../engine/src/engine/scripts/bench-session.js";
import {
  MANY_SESSION_SCENARIOS,
  prepareManySessions,
  prepareScenario,
  SESSION_MATRIX_VERSION,
  SESSION_SCENARIOS,
  type WorldGraphScenario,
} from "../../../engine/src/engine/scripts/session-bench-fixture.js";
import { runScenario } from "../../../engine/src/engine/scripts/session-bench.js";
import { loadPersistenceModule } from "../../../engine/src/engine/scripts/session-bench-persistence.js";
import { withBenchmarkDatabase } from "./database.js";
import {
  portableFixture,
  publishFixture,
  selectScenario,
} from "./fence-on-persistence.js";
import { evaluate, verifyControls, type Report } from "./verdict.js";

const hostRoot = fileURLToPath(new URL("../../../", import.meta.url));
const factory = fileURLToPath(
  new URL("./fence-on-persistence.ts", import.meta.url),
);
const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

const extension: WorldGraphScenario = {
  id: "world-graph-map-32-history",
  kind: "world-graph",
  shape: "history",
  source: "world-graph-benchmark",
  workload: "map-32",
  maxActions: 1024,
  buckets: [0, 100, 250, 500, 1000],
};

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    runs: { type: "string", default: "5" },
    warmups: { type: "string", default: "1" },
    seed: { type: "string", default: "session-bench-v1" },
    scenario: { type: "string" },
    "include-map-history": { type: "boolean" },
    "hosting-manifest": { type: "string" },
  },
});

const options = {
  runs: Number(values.runs),
  warmups: Number(values.warmups),
  seed: values.seed!,
};
const standard = [...SESSION_SCENARIOS, ...MANY_SESSION_SCENARIOS];
const selected = values.scenario
  ? [...standard, extension].filter(({ id }) => id === values.scenario)
  : [...standard];
assert.ok(selected.length, "Unknown scenario");
if (values["include-map-history"] && !selected.includes(extension))
  selected.push(extension);
assert.ok(values.out, "Specify a new output directory with --out");
assert.ok(globalThis.gc, "Start Node with --expose-gc");
assert.ok(
  Number.isInteger(options.runs) &&
    options.runs >= 1 &&
    options.runs <= 5 &&
    Number.isInteger(options.warmups) &&
    options.warmups >= 1 &&
    options.warmups <= 3,
  "Use 1–5 runs and 1–3 warmups",
);
const out = resolve(values.out);
const parent = resolve(out, "..");
await mkdir(parent, { recursive: true });
await mkdir(out); // Keep each recording immutable, including partial runs.
const write = (name: string, value: unknown) =>
  writeFile(join(out, `${name}.json`), JSON.stringify(value, null, 2) + "\n");

const sha = async (path: string) =>
  createHash("sha256")
    .update(await readFile(join(hostRoot, path)))
    .digest("hex");
const migrations = (await readdir(join(hostRoot, "server/migrations"))).sort();
const manifest = {
  schemaVersion: 1,
  recordedAt: new Date().toISOString(),
  hostCommit: git(hostRoot, "rev-parse", "HEAD"),
  hostStatus: git(hostRoot, "status", "--porcelain"),
  engineCommit: git(join(hostRoot, "engine"), "rev-parse", "HEAD"),
  engineStatus: git(join(hostRoot, "engine"), "status", "--porcelain"),
  engineMatrixVersion: SESSION_MATRIX_VERSION,
  adapterSha256: await sha("server/src/persistence.ts"),
  admissionSha256: await sha("server/src/content/admission.ts"),
  migrations: Object.fromEntries(
    await Promise.all(
      migrations.map(async (name) => [
        name,
        await sha(`server/migrations/${name}`),
      ]),
    ),
  ),
  hosting: values["hosting-manifest"]
    ? JSON.parse(await readFile(values["hosting-manifest"], "utf8"))
    : null,
  options,
  scenarios: selected.map(({ id }) => id),
  combinedMapHistory: selected.includes(extension)
    ? "d05-map-history-v1"
    : "unmeasured",
};

async function runCase(id: string, mode: string): Promise<Report> {
  const name = `${id}.${mode}`;
  if (id === extension.id) {
    // Separate versioned case because the upstream CLI has a fixed matrix.
    const host =
      mode === "memory" ? undefined : await loadPersistenceModule(factory);
    const result = await runScenario(
      prepareScenario(extension, options.seed),
      options,
      globalThis.gc,
      host?.create,
    );
    const report = { results: [result], manySessionResults: [] };
    await write(name, {
      ...report,
      suite: "d05-map-history-v1",
      adapter: host?.adapter ?? "memory",
    });
    return report;
  }

  const file = join(out, `${name}.json`);
  await bench([
    "--scenario",
    id,
    "--runs",
    values.runs!,
    "--warmups",
    values.warmups!,
    "--seed",
    options.seed,
    "--out",
    file,
    ...(mode === "memory" ? [] : ["--persistence", factory]),
  ]);
  return JSON.parse(await readFile(file, "utf8"));
}

async function measurePhase(pool: Pool, mode: string, id: string) {
  // Coarse diagnostics for the entire CLI case, including warm-ups and reference
  // passes. These are deliberately separate from its timed command samples.
  const baseline = process.cpuUsage();
  const started = performance.now();
  const delay = monitorEventLoopDelay({ resolution: 20 });
  let peakPoolWaiters = 0;
  const timer = setInterval(() => {
    peakPoolWaiters = Math.max(peakPoolWaiters, pool.waitingCount);
  }, 20);
  delay.enable();
  try {
    const report = await runCase(id, mode);
    const diagnostics = {
      wallMs: performance.now() - started,
      cpuMicroseconds: process.cpuUsage(baseline),
      eventLoopDelayP95Ms: delay.percentile(95) / 1e6,
      eventLoopDelaySamples: delay.count,
      peakPoolWaitersSampled: peakPoolWaiters,
      processPeakRssKiB: process.resourceUsage().maxRSS,
    };
    await write(`${id}.${mode}.diagnostics`, diagnostics);
    return report;
  } finally {
    clearInterval(timer);
    delay.disable();
  }
}

async function persistedMetadata(pool: Pool) {
  const {
    rows: [metadata],
  } = await pool.query(
    `select (select count(*)::int from sessions) as sessions,
       (select count(*)::int from saves) as saves,
       (select count(*)::int from session_epochs) as session_dependencies,
       (select count(*)::int from save_epochs) as save_dependencies,
       (select coalesce(sum(pg_column_size(checkpoints)),0)::int from sessions) as checkpoint_column_bytes`,
  );
  return metadata;
}

await withBenchmarkDatabase(async (pool, postgres) => {
  await write("manifest", { ...manifest, postgres });
  const results: unknown[] = [];
  const saveVerdict = () =>
    write("verdict", {
      complete: results.length === selected.length,
      evidence:
        !values.scenario && options.runs === 5 && manifest.hosting
          ? "candidate recording; compare at least two recordings before an owner decision"
          : "diagnostic recording",
      combinedMapHistory: manifest.combinedMapHistory,
      results,
    });
  await saveVerdict();
  for (const row of selected) {
    const prepared =
      "buckets" in row
        ? prepareScenario(row, options.seed)
        : prepareManySessions(row, options.seed);
    const { campaign } = prepared.built;
    const fixture = await publishFixture(
      pool,
      prepared.built,
      prepared.seed,
      true,
    );
    const memory = await measurePhase(pool, "memory", row.id);
    selectScenario({
      pool,
      fixture,
      campaignId: campaign.id,
      version: campaign.version,
      fence: false,
    });
    const unfenced = await measurePhase(pool, "unfenced", row.id);
    verifyControls(memory, unfenced);
    selectScenario({
      pool,
      fixture,
      campaignId: campaign.id,
      version: campaign.version,
      fence: true,
    });
    const fenced = await measurePhase(pool, "fenced", row.id);
    verifyControls(memory, fenced);
    const metadata = await persistedMetadata(pool);
    assert.ok(metadata.sessions > 0);
    assert.ok(
      metadata.checkpoint_column_bytes > 0,
      "Session checkpoints were not persisted",
    );
    assert.equal(metadata.session_dependencies, metadata.sessions);
    assert.equal(metadata.save_dependencies, metadata.saves);
    results.push({
      scenario: row.id,
      campaignDigest: digestPortableCampaign(portableFixture(prepared.built)),
      checks: evaluate(fenced),
      lastFactoryRun: metadata,
    });
    await saveVerdict();
  }
});
