/**
 * Moves a member to a new sign-in identity (`rebind-identity.ts`, issue #120). An operator runs
 * it by hand against the deployed database, with `api` stopped and a backup taken first (the
 * admin-bootstrap section of `CLAUDE.md`), so no sign-in can link either pair while it runs.
 *
 *   node dist/server/src/rebind-identity-cli.js <from-provider> <from-subject> <to-provider> <to-subject> [--apply]
 *
 * Without `--apply` it prints what it would change and changes nothing.
 */
import { Pool } from "pg";
import { RebindRefused, rebindIdentity } from "./rebind-identity.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const positional = args.filter((arg) => arg !== "--apply");
const [fromProvider, fromSubject, toProvider, toSubject] = positional;
if (
  positional.length !== 4 ||
  !fromProvider ||
  !fromSubject ||
  !toProvider ||
  !toSubject
) {
  console.error(
    "usage: rebind-identity-cli.ts <from-provider> <from-subject> <to-provider> <to-subject> [--apply]",
  );
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const pool = new Pool({ connectionString: databaseUrl });

try {
  const result = await rebindIdentity(
    pool,
    { provider: fromProvider, subject: fromSubject },
    { provider: toProvider, subject: toSubject },
    { apply },
  );
  const move = `${fromProvider}:${fromSubject} -> ${toProvider}:${toSubject}`;
  console.log(
    result.applied
      ? `rebound player ${result.playerId} (${move}); ended ${result.sessions} session(s)`
      : `would rebind player ${result.playerId} (${move}) and end ${result.sessions} session(s); nothing changed -- pass --apply`,
  );
} catch (error) {
  if (!(error instanceof RebindRefused)) throw error;
  console.error(`refused: ${error.message}; nothing changed`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
