# Content epochs: backup, restore and retention

What an operator needs to know to back up, restore and reason about the content this server
serves (engine plan 54, D1.2 and D3 §5.3–§7; issue #132). The code is `server/src/content/`;
`server/src/content/recovery.test.ts` proves each behaviour below against a real Postgres.

## What an epoch is

An epoch is one exact, immutable build of a campaign, keyed by `(campaign_id,
campaign_version)` in `content_epochs`. Its `epoch` column holds the form the engine restores
(`{campaign, attachments, strings}`). Its `digest` is `epochDigest` over that form. A
publication (`content_publications` plus `content_publication_entries`) names the epochs on
offer. `content_current` points at the current publication and carries `state_seq`, which
moves on every publication and every deletion.

A campaign's version on the server is the version the registry stamped, not always the
authored one:

- **`<authored>+att.<12 hex>`**: a host with a published manifest attachment (the Getting
  Started side quest).
- **`<authored>+ext.<12 hex>`**: a campaign with player or admin extensions merged in
  (`CLAUDE.md`, 2026-11-29).

Both are ordinary epochs. A restart, a withdrawal or a rollback treats them exactly like an
unstamped one.

## Sessions left on an older version

A running session moves to a new version only when it is resumed and the engine can adopt it:
the campaign's `migration.nodeMap` maps the session's nodes first, then the story graph's
`adoptContent` refuses if a visited node, an achievement or the current choice is gone. A
refused session stays pinned to the version it was on and keeps playing there.

The admin status response lists those sessions as `pinned`: one `{campaignId, version,
sessions}` entry per active session count on a version that is not the campaign's current one
(issue #151, `server/src/routes/admin.ts`'s `pinnedSessions`). The admin catalog shows it as
the **Pinned sessions** column. A version that still has entries after players have resumed is
one the new version's migration did not cover; ended sessions are not counted.

## What a backup must cover

| Store       | What it holds                                                                     | Backed up                                    |
| ----------- | --------------------------------------------------------------------------------- | -------------------------------------------- |
| `db`        | Every table: players, sessions, saves, epochs, publications, `content_current`, … | Whole, as one consistent snapshot            |
| `ledger-db` | The external deletion ledger: contentless, append-only                            | Separately, and **never restored with `db`** |

Take the main database whole, in one consistent snapshot (`pg_dump` of the database, or a
volume snapshot with Postgres stopped). Never take a subset of tables. Sessions and saves pin
the epochs they run on (`session_epochs`, `save_epochs`, `grant_epochs` and `run_epochs`,
each `on delete restrict`), and a publication names epochs by key. A partial restore can leave
a publication naming an epoch that is not there, and the server then refuses to start (below).

The ledger exists so that a restore of `db` cannot undo a deletion. Restoring `adventures-ledger`
together with `adventures-db` defeats that (`CLAUDE.md`, 2026-10-29).

`BACKUP_RETENTION_DAYS` (at most 30) is the operator's statement of how long a backup copy of
`db` survives. A deletion's confirmation reports it, because a deleted submission stays in
backups until they expire.

## Restore and startup order

1. **Stop `api`.** Every process that holds a runtime should be down. A process left running
   sees `state_seq` move backwards on its next request, closes its gate (nothing but core
   content is served) and starts a reconcile. That is safe but noisy.
2. **Restore `db`** from one snapshot. Leave `ledger-db` as it is.
3. **Start `api`.** The boot, in order (`server/src/app.ts`):
   1. The runtime is held, so nothing but core content is served yet.
   2. It hydrates from the current publication alone (`createServerDemoFromCurrent`). No
      campaign source is read. Every held epoch is checked against its digest.
   3. It reconciles the external ledger (`reconcileDeletions`). Any deletion recorded after the
      backup was taken comes back as `pending` and is purged again.
   4. Once the reconcile reports done, the runtime is released and the gate opens.
4. **Confirm** on the admin status page: the current publication is the one you expected, and
   `lastError` is empty.

A restored host serves exactly what the backup's current publication named, with the same
publication id, `state_seq` and digests. Sessions resume at their backed-up revision on the
version they recorded, and save, load and branch work. The next publication commits on top of
the restored head; identity sequences are restored with the data, so it cannot collide.

## An older release's save after a restore

`recovery.test.ts` proves that a save an older engine wrote still plays after a restore (issue
#134). The test, in order:

| Step                | What happens                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Writer              | Engine `0.10.0`. The save is the engine's committed fixture `engine/src/engine/fixtures/saves/story-graph-active.json` (W104), two actions into the campaign   |
| Reader              | The pinned engine, `0.16.0` (`engine/` at `9a67c39`)                                                                                                           |
| Older epoch         | `bulgaria-bureaucracy@2.0.0`, from `public/campaigns/bulgaria-bureaucracy.json`. It is published, and the save is stored on it, which pins it in `save_epochs` |
| Newer epoch         | `bulgaria-bureaucracy@2.1.0`, a copy with one string changed, so it has a different digest. It is published, and becomes current                               |
| Backup              | Every table, in one go                                                                                                                                         |
| After the backup    | The save is loaded and played on. That session is lost in the restore                                                                                          |
| Restore and startup | Every table restored, then a fresh host (`forgetContentRuntime` and `createServerDemoFromCurrent`): no warm cache and no campaign source read                  |

The fresh host must boot onto the backed-up publication id and `state_seq`, with `2.1.0`
current. Both epochs must come back with the digests they were backed up with, and each must
still match `epochDigest`. The save must then load on `2.0.0`, unmigrated and still
`replayCompatible`, with the same game id, seed, node, turn, variables, achievements and action
log it was written with. It must continue through one accepted action, still on `2.0.0`.
Historical replay is supported for it: replaying the whole lineage from `2.0.0` must reproduce
the stored state byte for byte (`verifyReplay`, `{ ok: true }`).

To reproduce it, start the dev database and run the file:

```bash
ADVENTURES_DB_PORT=55432 docker compose -p recovery -f server/docker-compose.yml up -d db
DATABASE_URL=postgres://adventures:adventures@127.0.0.1:55432/adventures npm run migrate --prefix server -- up
DATABASE_URL=postgres://adventures:adventures@127.0.0.1:55432/adventures npm test --prefix server -- src/content/recovery.test.ts
```

Bumping the engine pin re-runs this test against the new reader. A reader that can no longer
load or replay the `0.10.0` save fails here before it ships.

## What a boot refuses

Hydration checks every epoch the database holds, not only the current ones, and reacts in one
of three ways.

| Condition                                                                          | Outcome                                                                                                                                                                        |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Missing**: the current publication names an epoch `content_epochs` does not hold | The boot fails: `content publication "<id>" names campaign "<c>" version "<v>", which content_epochs does not hold`                                                            |
| **Tampered**: an epoch no longer matches its stored digest                         | The boot fails: `content epoch "<c>" version "<v>" failed its integrity check: invalid_state`                                                                                  |
| **Unsupported**: an epoch's kind is gone or changed its version                    | The boot succeeds. The epoch is withheld (`view().withheld`); new starts and its existing sessions are refused with `campaign_version_unsupported`; every other campaign plays |

A missing epoch cannot happen while the schema's foreign keys hold: deleting one that anything
names fails. It takes a partial restore or a write with constraints switched off. Both
fail-closed outcomes stop the process before it binds a port. Restore again from a whole
snapshot. Never edit `content_epochs` by hand to get past them: a digest is what lets every
process and every replay agree on what a version means.

An unsupported epoch carries the engine's `epoch_unsupported` warning with `campaignId`,
`campaignVersion` and `potentialRegression`. It is the expected outcome after an engine upgrade
retires a kind. Pinning an engine that still has the kind brings the epoch back without any
data change.

## Rollback

A rollback is a publication, not a restore. It commits a new publication whose entries are an
earlier one's, onto epochs the database already holds (`commitPublication` with `reason:
"rollback"`). `state_seq` moves forward, so a running process catches up on its next request.
A restarted one boots onto the same thing. A withdrawn campaign's sessions keep playing on the
version they recorded throughout, and after the rollback new starts get that version again,
stamped suffix included.

## Retention, per reference class

Nothing below is evicted on a timer or a size bound. A process holds every epoch the database
holds; `SESSION_CACHE_LIMIT` bounds cached sessions, never epochs.

| Class                                             | Kept                                                                                                       |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Epochs (`content_epochs`)                         | Forever. Insert-only; removed only by a submission's permanent deletion, and never while anything pins one |
| Publications and their entries                    | Forever. Insert-only; a deletion replaces an affected entry with a marker                                  |
| Sessions, saves, offline grants and runs          | Until their owner or a deletion removes them; each pins the epochs it names                                |
| Session captures                                  | `CAPTURE_RETENTION_DAYS`, default 30 (`docs/session-capture.md`)                                           |
| Tombstones (session, save, grant, run)            | 365 days, then swept                                                                                       |
| Deletion records (`content_deletions`) and ledger | Forever. Contentless                                                                                       |
| Backups of `db`                                   | `BACKUP_RETENTION_DAYS`, at most 30, owned by the operator's backup provider                               |
