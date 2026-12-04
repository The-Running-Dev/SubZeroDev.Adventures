# Schema migrations: expand, then contract

Every migration in `server/migrations/` must leave the previous release working against the
migrated schema. A change that would break it ships in two releases: an expand now and a
contract later. `server/src/migrations-compat.test.ts` enforces this in `npm test --prefix
server` (issue #26).

## Why the previous release matters

The deployed API applies pending migrations itself, before it binds a port
(`MIGRATE_ON_START`, `server/src/migrate-on-start.ts`). Two ways leave an older release
running against the newer schema:

- **Rollback.** Migrations have no down step, and the deploy does not reverse them. Rolling
  back means starting the previous image on the schema the newer one migrated.
- **Overlap.** A blue-green deploy (issue #26) keeps the old process serving until the new one
  reports ready on `/readyz`. Today's single container overlaps only for the few seconds of a
  restart. Blue-green makes that the normal state.

In both cases the previous release reads and writes a schema it was not written for. If a
migration dropped a column it selects, or made one it never writes `not null`, every request
on that path fails.

## The rule

A release's migrations may only expand the schema.

| Expand: allowed in any release                                  | Contract: needs a later release or a `-- contract:` line                   |
| --------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `create table`, and any constraint, index or trigger on it      | `drop table`, `drop column`, `drop constraint`, `drop default`, and others |
| `add column` that is nullable, has a `default`, or is generated | `rename` of a table, column or constraint                                  |
| `create index` (not unique) on an existing table                | `alter column ... type`                                                    |
| A backfill `update` of a column this release adds               | `set not null` on an existing table                                        |
|                                                                 | `add column ... not null` without a default                                |
|                                                                 | `add constraint` (check, unique, foreign key) on an existing table         |
|                                                                 | `create unique index` or `create trigger` on an existing table             |
|                                                                 | `truncate`                                                                 |

## Making a contracting change

Take three steps, in separate releases:

1. **Expand.** Add the new shape beside the old one: a new nullable column, or a new table.
   This release's code writes both shapes and reads the new one, falling back to the old one.
2. **Move.** Backfill the new shape. Stop reading and writing the old one in code.
3. **Contract.** Once no release that uses the old shape can run again, drop it or tighten it.
   This includes the image you would roll back to. The contract migration carries a
   `-- contract:` line naming the release that stopped using the old shape:

   ```sql
   -- contract: the previous release (#150) never reads or writes players.legacy_slug.
   alter table players drop column legacy_slug;
   ```

A contract migration moves the oldest image you can safely roll back to. The image that last
used the old shape is no longer a rollback target once the contract is deployed.

## What the check does and does not catch

The check is lexical, not a SQL parser. It strips comments and dollar-quoted function bodies,
splits each file into statements, and flags the contracting forms in the table above. A
constraint, index or trigger on a table the same file creates is not flagged, because nothing
older writes to that table.

A file passes if it has no findings, or if it carries a line starting `-- contract:` followed by
a reason. The reason is for the reviewer. The check only requires that one exists.

It does not judge:

- **Data rewrites.** An `update` or `delete` that changes values the previous release reads,
  such as `007_identities.sql`'s `kind = 'member'`.
- **A changed default** that the previous release relies on, set with `set default`.
- **A non-unique index**, which can slow a hot write but never rejects one.

Review those by hand against the previous release's code.

## Migrations from before the rule

Six migrations from before the rule contract the schema. They ran when nothing overlapped, and
they have already run everywhere, so they stay as written. The test lists them in
`GRANDFATHERED` with the reason for each:

| Migration                          | What it contracts                                          |
| ---------------------------------- | ---------------------------------------------------------- |
| `005_session_progress_columns.sql` | `set not null` on columns the previous release never wrote |
| `007_identities.sql`               | Drops `players.github_id`, narrows `players_kind_check`    |
| `013_content_submissions.sql`      | Adds `content_sources_owner_shape` to an existing table    |
| `015_save_saved_at.sql`            | `set not null` on `saves.saved_at`                         |
| `016_offline_archive.sql`          | Adds a trigger to `sessions`                               |
| `020_content_deletion.sql`         | Makes the `content_sources` owner key `on delete restrict` |

The list is closed: the test refuses an entry newer than `021`, and an entry that no longer
contracts. A new contracting migration uses `-- contract:` instead.
