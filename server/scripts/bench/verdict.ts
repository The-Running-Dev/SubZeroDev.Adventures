import assert from "node:assert/strict";
import type { runManySessions } from "../../../engine/src/engine/scripts/session-concurrency-bench.js";
import type { runScenario } from "../../../engine/src/engine/scripts/session-bench.js";

export interface Report {
  results: Awaited<ReturnType<typeof runScenario>>[];
  manySessionResults: Awaited<ReturnType<typeof runManySessions>>[];
}

export function verifyControls(reference: Report, actual: Report) {
  const states = (report: Report) =>
    report.results.map((row) => ({
      scenario: row.scenario.id,
      inputDigest: row.inputDigest,
      verification: row.verification,
      bytesWritten: row.bytesWritten,
      adapterCalls: row.adapterCalls,
      replayFixture: row.captureReplay.fixture,
    }));
  assert.deepEqual(states(actual), states(reference));
  const many = (report: Report) =>
    report.manySessionResults.map((row) => {
      switch (row.shape) {
        case "concurrency":
          return {
            scenario: row.scenario,
            verification: row.verification,
            levels: row.levels.map(({ sessions, commands }) => ({
              sessions,
              commands,
            })),
          };
        case "cache-churn":
          return {
            scenario: row.scenario,
            verification: row.verification,
            limits: row.limits.map(
              ({
                cacheLimit,
                hits,
                reloads,
                evictions,
                settledProbeReloads,
              }) => ({
                cacheLimit,
                hits,
                reloads,
                evictions,
                settledProbeReloads,
              }),
            ),
          };
        case "pinned-excess":
          return {
            scenario: row.scenario,
            verification: row.verification,
            loadReloads: row.loadReloads,
            inFlightProbeReloads: row.inFlightProbeReloads,
            settledProbeReloads: row.settledProbeReloads,
          };
      }
    });
  assert.deepEqual(many(actual), many(reference));
}

function median(values: readonly (number | null)[]) {
  assert.ok(values.length);
  assert.ok(
    values.every((value) => value !== null),
    "Missing heap sample",
  );
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function evaluate(report: Report) {
  const checks: {
    name: string;
    value: number;
    target: number;
    pass: boolean;
  }[] = [];
  const max = (name: string, value: number, target: number) =>
    checks.push({ name, value, target, pass: value <= target });

  for (const row of report.results) {
    const limit: Record<string, number> = {
      "story-bureaucracy": 15,
      "simulation-long-horizon": 60,
      "world-graph-density-map-8": 40,
      "world-graph-density-map-16": 100,
      "world-graph-history": 100,
      "world-graph-density-map-32": 300,
      "world-graph-map-32-history": 300,
    };
    const target = limit[row.scenario.id];
    if (target === undefined) continue;
    for (const bucket of row.buckets) {
      max(
        `command p95 ms, history ≥${bucket.fromHistory} (${bucket.samples} samples)`,
        bucket.command.p95Ms,
        target,
      );
    }
  }
  for (const row of report.manySessionResults) {
    switch (row.shape) {
      case "concurrency": {
        const four = row.levels.find(({ sessions }) => sessions === 4)!;
        const throughput = median(four.throughputCommandsPerSecond);
        checks.push({
          name: "four 8×8 sessions, median commands/s",
          value: throughput,
          target: 100,
          pass: throughput >= 100,
        });
        max("four-session burst command p95 ms", four.command.p95Ms, 400);
        break;
      }
      case "cache-churn": {
        const samples = row.limits.find(
          ({ cacheLimit }) => cacheLimit === 16,
        )?.heapPerCachedSessionBytes;
        assert.ok(samples?.length);
        max(
          "median retained heap bytes/session at cache 16",
          median(samples),
          64 * 1024,
        );
        break;
      }
      case "pinned-excess": {
        assert.ok(row.heapInFlightBytes && row.heapSettledBytes);
        const samples = row.heapInFlightBytes.map((value, i) => {
          const settled = row.heapSettledBytes?.[i];
          assert.ok(value !== null && settled != null, "Missing heap sample");
          return (value - settled) / row.excess;
        });
        max(
          "median pinned excess heap bytes/session",
          median(samples),
          256 * 1024,
        );
        break;
      }
    }
  }
  return checks;
}
