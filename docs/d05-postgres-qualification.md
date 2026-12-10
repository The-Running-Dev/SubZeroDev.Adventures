# D05 PostgreSQL qualification

GameEngine accepted the Adventures pilot envelope provisionally and called for a rerun with publication fencing enabled on the first production database class. The S186 reports remain the development baseline. See the [owner decision](https://github.com/The-Running-Dev/SubZeroDev.GameEngine/pull/737) and [Adventures #157](https://github.com/The-Running-Dev/SubZeroDev.Adventures/issues/157).

## Run the matrix

Use a fresh Adventures checkout with its pinned engine and a disposable PostgreSQL 17 instance representative of the intended database class. The database role needs permission to create and drop its own databases on that instance. Create an empty control database named `adventures_d05_control` and provide its connection string in `BENCH_DATABASE_URL` using your local secret mechanism. The runner checks the control database name, creates a randomly named database, applies Adventures' migrations and drops that database after closing its pool. Never point it at the production instance. If a process is killed before cleanup, list the disposable instance's `adventures_d05_run_*` databases and remove the abandoned one after verifying its owner and that it is idle.

From the Adventures root, using Node 24 on Linux:

```bash
git submodule update --init
npm ci
npm ci --prefix server
server/node_modules/.bin/tsc -p server/tsconfig.bench.json
node --expose-gc --import ./server/node_modules/tsx/dist/loader.mjs \
  server/scripts/bench/run-fence-on.ts --scenario story-bureaucracy \
  --runs 1 --out ../d05-smoke
```

The smoke publishes the fixture via Adventures' normal content path, proves a missing admission and a deleted epoch both block writes, and verifies that the same writes succeed through the unfenced control. The runner checks for checkpoint and epoch-dependency rows after measured writes. The initial probe, each warm-up and each measured or reference run start with empty session and save tables. Publication and migrations are outside timed commands.

For each of two independent recordings, provide an operator manifest JSON with the chosen database class, hosting allocations, volume type, database routing and RTT, runtime/image digests, and normal background load. Keep credentials and internal connection strings outside the manifest. The runner captures PostgreSQL settings and code revisions automatically. Set `BENCH_POOL_MAX` only if the representative host differs from the default of 10.

```bash
node --expose-gc --import ./server/node_modules/tsx/dist/loader.mjs \
  server/scripts/bench/run-fence-on.ts --runs 5 --warmups 1 \
  --hosting-manifest ../d05-hosting.json --include-map-history --out ../d05-run-1
node --expose-gc --import ./server/node_modules/tsx/dist/loader.mjs \
  server/scripts/bench/run-fence-on.ts --runs 5 --warmups 1 \
  --hosting-manifest ../d05-hosting.json --include-map-history --out ../d05-run-2
```

The runner invokes the pinned engine's existing `--persistence` CLI separately for each standard matrix scenario. Scenarios can reuse a campaign ID and version for different fixtures, so each publication lives in its own reset state. Each scenario records a memory control, an unfenced PostgreSQL control and the fenced run. The separate `d05-map-history-v1` case uses the same engine harness for 1,024 one-tick commands on 32×32. It is intentionally opt-in because it is expensive. Omit it only if the verdict explicitly excludes that combination. The pinned engine includes S187: each single-session run captures its session as a replay fixture after the last command, then replays it and compares its checkpoints. None of this is inside a timed command. The runner requires every control to produce the same fixture digest. Report the capture and replay timings beside the command verdict, never as part of it.

## Review the evidence

Read `manifest.json`, the raw reports and `verdict.json` together. The runner compares single-session final digests, counts and logical bytes across controls. The engine compares every many-session case against its own sequential/unbounded reference. The CLI exposes many-session percentile distributions and sample counts, while raw per-command samples are available for single-session cases. Whole-case diagnostics include warm-ups, reference work and setup. They show CPU, event-loop delay and sampled pool waiters. They do not measure per-command pool-acquisition lag or isolate physical writes. `lastFactoryRun.checkpoint_column_bytes` is the footprint of the checkpoint values on the final persisted rows, not their cumulative write volume. If I/O or pool wait is material to the verdict, collect corresponding PostgreSQL and host telemetry alongside both recordings.

Review each accepted p95, throughput and cache target across both recordings using the recorded values and spread. A scenario can complete successfully yet miss a target, so check the individual verdicts and confirm both reports cover the required matrix. Keep the 8×8 load and cache findings scoped to their fixtures. Inspect representative large-state cache residency separately before claiming the same per-session memory bounds at those sizes. A single diagnostic run or skipped database suite cannot establish a supported configuration.

Run the server regressions against a separate migrated PostgreSQL test database. Set `DATABASE_URL` to that database and run:

```bash
npm run migrate --prefix server up
npm run typecheck --prefix server
npm run build --prefix server
npm run verify:contract --prefix server
npm test --prefix server
```

Link both immutable recordings and the bounded verdict in #157 and the engine's D05 register. If a target fails, preserve the measurements and record which case failed or remains unqualified for the owner to resolve.
