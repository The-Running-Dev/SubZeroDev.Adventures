/**
 * The expand/contract rule for schema migrations (`docs/migrations.md`, issue #26): a release's
 * migrations must leave the previous release working against the migrated schema, because
 * `MIGRATE_ON_START` runs them before the new process binds a port, while the old one may still
 * be serving. This test fails on any migration that contracts the schema for code that does not
 * know about the change, unless the file says why it is safe with a `-- contract:` line.
 *
 * It is a lexical check over plain SQL, not a SQL parser. It catches the usual ways a migration
 * breaks old code; a reviewer still has to read data rewrites (`update`, `delete`), which it does
 * not try to judge.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const migrationsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "migrations",
);

/** Every migration written before the rule existed, when no two releases overlapped. Each one
 *  contracts the schema and stays as written: it has already run everywhere. The list is
 *  closed. A new migration that contracts carries a `-- contract:` line instead. */
const GRANDFATHERED: Readonly<Record<string, string>> = {
  "005_session_progress_columns.sql":
    "sets not null on columns the previous release never wrote",
  "007_identities.sql":
    "drops players.github_id and narrows players_kind_check",
  "013_content_submissions.sql":
    "adds content_sources_owner_shape to an existing table",
  "015_save_saved_at.sql":
    "sets not null on saves.saved_at, which the previous release never wrote",
  "016_offline_archive.sql": "adds a trigger to the existing sessions table",
  "020_content_deletion.sql":
    "replaces the content_sources owner foreign key with on delete restrict",
};
const LAST_GRANDFATHERED = "021";

const CONTRACT_MARKER = /^\s*--\s*contract:\s*\S/im;

interface Finding {
  readonly rule: string;
  readonly statement: string;
}

/** Comments and dollar-quoted bodies removed, whitespace collapsed, lower-cased. Bodies go
 *  because a function's `;` would otherwise split it into statements that mean nothing. */
function normalize(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\$([a-z_]*)\$[\s\S]*?\$\1\$/gi, " $$body$$ ")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

const NAME = String.raw`(?:"[^"]+"|[a-z_][a-z0-9_.]*)`;

function stripQuotes(name: string): string {
  return name.replace(/"/g, "");
}

/** Splits an `alter table` body into its top-level actions, so `add column ... check (a, b)`
 *  stays one clause. */
function topLevelClauses(body: string): string[] {
  const clauses: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < body.length; index++) {
    const character = body[index];
    if (character === "(") depth++;
    else if (character === ")") depth--;
    else if (character === "," && depth === 0) {
      clauses.push(body.slice(start, index).trim());
      start = index + 1;
    }
  }
  clauses.push(body.slice(start).trim());
  return clauses.filter((clause) => clause.length > 0);
}

/** What in one migration file would break the previous release, statement by statement. A
 *  constraint, index or trigger on a table the same file creates is not a finding: nothing
 *  older can be writing to it. */
function contractingStatements(sql: string): Finding[] {
  const statements = normalize(sql)
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);

  const created = new Set<string>();
  for (const statement of statements) {
    const match = new RegExp(
      String.raw`^create (?:unlogged )?table (?:if not exists )?(${NAME})`,
    ).exec(statement);
    if (match) created.add(stripQuotes(match[1]));
  }
  const existing = (table: string) => !created.has(stripQuotes(table));

  const findings: Finding[] = [];
  const flag = (rule: string, statement: string) =>
    findings.push({ rule, statement });

  for (const statement of statements) {
    if (
      /\bdrop (?:table|column|constraint|view|materialized view|type|function|trigger|schema|default)\b/.test(
        statement,
      )
    )
      flag("drop", statement);
    if (/\brename\b/.test(statement)) flag("rename", statement);
    if (/\balter column \S+ (?:set data )?type\b/.test(statement))
      flag("retype", statement);
    if (/^truncate\b/.test(statement)) flag("truncate", statement);

    const alter = new RegExp(
      String.raw`^alter table (?:if exists )?(?:only )?(${NAME}) (.*)$`,
    ).exec(statement);
    if (alter && existing(alter[1])) {
      for (const clause of topLevelClauses(alter[2])) {
        if (/\bset not null\b/.test(clause)) flag("set not null", statement);
        if (
          /^add constraint\b/.test(clause) ||
          /^add (?:check|unique|primary key|foreign key)\b/.test(clause)
        )
          flag("add constraint", statement);
        if (
          /^add (?:column )?/.test(clause) &&
          !/^add (?:constraint|check|unique|primary key|foreign key)\b/.test(
            clause,
          ) &&
          /(?<!\bis )\bnot null\b/.test(clause) &&
          !/\b(?:default|generated)\b/.test(clause)
        )
          flag("add not null column without default", statement);
      }
    }

    const index = new RegExp(
      String.raw`^create unique index (?:concurrently )?(?:if not exists )?(?:${NAME} )?on (?:only )?(${NAME})`,
    ).exec(statement);
    if (index && existing(index[1])) flag("unique index", statement);

    const trigger = new RegExp(
      String.raw`^create (?:or replace )?(?:constraint )?trigger ${NAME} .*? on (${NAME})`,
    ).exec(statement);
    if (trigger && existing(trigger[1])) flag("trigger", statement);
  }
  return findings;
}

describe("contractingStatements", () => {
  it.each([
    ["drop", "alter table players drop column github_id;"],
    ["drop", "drop table old_things;"],
    ["rename", "alter table players rename column kind to sort;"],
    ["rename", "alter table players rename to people;"],
    [
      "retype",
      "alter table saves alter column blob type jsonb using blob::jsonb;",
    ],
    ["retype", "alter table saves alter column blob set data type jsonb;"],
    ["set not null", "alter table saves alter column saved_at set not null;"],
    [
      "add constraint",
      "alter table players add constraint x check (kind <> '');",
    ],
    [
      "add not null column without default",
      "alter table players add column flag boolean not null;",
    ],
    ["unique index", "create unique index players_by_slug on players (slug);"],
    [
      "trigger",
      "create trigger t before update on sessions for each row execute function f();",
    ],
    ["truncate", "truncate saves;"],
  ])("flags %s", (rule, sql) => {
    expect(contractingStatements(sql).map((finding) => finding.rule)).toContain(
      rule,
    );
  });

  it.each([
    "create table things (id uuid primary key, name text not null);",
    "alter table players add column profile_public boolean not null default false;",
    "alter table players add column fault_capture_consented_at timestamptz;",
    "alter table sessions add column campaign_version text generated always as (blob::jsonb ->> 'campaignVersion') stored;",
    "alter table content_sources add column owner_player_id uuid references players(player_id) on delete cascade, add column status text not null default 'pending' check (status in ('pending', 'approved'));",
    "create index sessions_by_player on sessions (profile_id);",
    "create table a (id uuid primary key); create table b (id uuid primary key, a uuid); alter table a add constraint a_b foreign key (id) references b(id); create unique index b_once on b (a);",
    "-- alter table players drop column github_id;\nselect 1;",
    "create function f() returns trigger language plpgsql as $$ begin drop table x; return new; end $$;",
    "update saves set saved_at = '1970-01-01T00:00:00.000Z' where saved_at is null;",
  ])("passes an expand-only migration: %s", (sql) => {
    expect(contractingStatements(sql)).toEqual([]);
  });
});

describe("server/migrations", () => {
  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  it("holds only SQL migrations the check can read", () => {
    expect(
      readdirSync(migrationsDir).filter((file) => !file.endsWith(".sql")),
    ).toEqual([]);
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files)("%s keeps the previous release working", (file) => {
    const sql = readFileSync(join(migrationsDir, file), "utf8");
    if (file in GRANDFATHERED || CONTRACT_MARKER.test(sql)) return;
    const findings = contractingStatements(sql);
    expect(
      findings,
      `${file} contracts the schema for the release before it. Split it into an expand migration now and a contract migration in a later release, or add a "-- contract: <why the previous release is safe>" line (docs/migrations.md).`,
    ).toEqual([]);
  });

  it("grandfathers only migrations older than the rule, and only ones that still need it", () => {
    for (const file of Object.keys(GRANDFATHERED)) {
      expect(files, `${file} is grandfathered but missing`).toContain(file);
      expect(
        file.slice(0, 3) <= LAST_GRANDFATHERED,
        `${file} is newer than the rule`,
      ).toBe(true);
      const sql = readFileSync(join(migrationsDir, file), "utf8");
      expect(
        contractingStatements(sql),
        `${file} no longer contracts; drop it from the list`,
      ).not.toEqual([]);
    }
  });
});
