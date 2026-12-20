import { Pool } from "pg";
import { buildApp } from "./app.js";
import {
  deploymentConfig,
  parseBackupRetentionDays,
  parseCaptureRetentionDays,
  parseContentRefreshSecret,
  parseInviteRequestsConfig,
  parseSessionCacheLimit,
} from "./deployment.js";
import { loadDiscussionForum } from "./discussions/registry.js";
import { migrateOnStart } from "./migrate-on-start.js";
import { sweepExpiredCaptures, sweepExpiredSessions } from "./maintenance.js";
import { sweepExpiredInviteRequests } from "./invite-requests.js";
import { parsePlatformInvites } from "./invites/platform.js";
import { loadMailer } from "./mail/registry.js";

const port = Number(process.env.PORT ?? 8787);
const siteUrl = process.env.SITE_URL ?? "http://localhost:5173";
const apiUrl = process.env.API_URL ?? "http://localhost:8787";
// Comma-separated extra browser origins allowed to call this API (`app.ts`'s
// `AppConfig.previewOrigins`) -- the tunnelled preview host in docs/preview.md is why this
// exists. Unset means "SITE_URL and nothing else", which is the posture every deployment
// had before it. Parsed here rather than in `app.ts` because `index.ts` is the one place
// this server reads `process.env` (issue #12).
const previewOrigins = (process.env.PREVIEW_ORIGINS ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter((entry) => entry !== "");
// How many sessions the engine store keeps in memory before evicting the least recently used
// (`deployment.ts`'s `parseSessionCacheLimit`). Read before anything connects, so a malformed
// value fails the start rather than the first content build.
const sessionCacheLimit = parseSessionCacheLimit(
  process.env.SESSION_CACHE_LIMIT,
);
// The operator's attested backup retention (`deployment.ts`'s `parseBackupRetentionDays`),
// which a deletion's confirmation states. Required, and at most 30: read before anything
// connects, so a deployment without one never starts.
const backupRetentionDays = parseBackupRetentionDays(
  process.env.BACKUP_RETENTION_DAYS,
);
// How long a session capture is kept (`deployment.ts`'s `parseCaptureRetentionDays`,
// docs/session-capture.md). Unset is the decided default of 30 days.
const captureRetentionDays = parseCaptureRetentionDays(
  process.env.CAPTURE_RETENTION_DAYS,
);
// The content publisher's shared secret for `POST /api/content/refresh` (issue #21,
// `deployment.ts`'s `parseContentRefreshSecret`). Unset leaves that trigger off; a value too
// short to be a secret fails the start.
const contentRefreshSecret = parseContentRefreshSecret(
  process.env.CONTENT_REFRESH_SECRET,
);
// The external deletion ledger, a database a restore of DATABASE_URL does not roll back
// (`content/ledger.ts`). Unset serves core content only.
const ledgerDatabaseUrl = process.env.LEDGER_DATABASE_URL;
const parsedInviteRequests = parseInviteRequestsConfig(
  process.env.INVITE_REQUESTS_OWNER,
  process.env.INVITE_REQUESTS_ENABLED,
  process.env.INVITE_REQUESTS_PROXY_CIDR,
  process.env.INVITE_REQUESTS_NOTIFY_EMAIL,
  process.env.INVITE_REQUESTS_DISCORD_WEBHOOK,
);
// MAIL_* (mail/registry.ts). Intake mails a confirmation link before a request reaches
// the queue, so enabled intake without mail fails the start rather than turning itself off.
const mailer = loadMailer();
if (parsedInviteRequests?.intakeEnabled && !mailer) {
  throw new Error(
    "MAIL_SMTP_HOST and MAIL_FROM are required when invite intake is enabled",
  );
}
if (parsedInviteRequests?.notify?.email && !mailer) {
  throw new Error(
    "MAIL_SMTP_HOST and MAIL_FROM are required for INVITE_REQUESTS_NOTIFY_EMAIL",
  );
}
// PLATFORM_INVITES_* (invites/platform.ts): Approve in the invite queue invites the member
// through Platform. Unset leaves the queue readable and Approve answering 503.
const platformInviteService = parsePlatformInvites(
  process.env.PLATFORM_INVITES_URL,
  process.env.PLATFORM_INVITES_SECRET,
);
const inviteRequests = parsedInviteRequests && {
  ...parsedInviteRequests,
  mailer,
  platform: platformInviteService,
};
if (
  process.env.NODE_ENV === "production" &&
  inviteRequests?.intakeEnabled &&
  !inviteRequests.trustedProxy
) {
  throw new Error(
    "INVITE_REQUESTS_PROXY_CIDR is required when production invite intake is enabled",
  );
}
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const pool = new Pool({ connectionString: databaseUrl });

// Off unless asked for. The deployment stack sets it; the dev stack still migrates through
// its one-shot `migrate` container. `true` brings the schema up here, under an advisory
// lock, before anything binds a port (migrate-on-start.ts). `migrations` is relative to the
// working directory, the same as the CLI's default.
//
// The deterministic upkeep that the one-shot container ran after `node-pg-migrate up`
// (issue #12) runs here too, once per start and after the migrations, so retiring that
// container does not retire the sweep. Like the container, a failure stops the start.
if (process.env.MIGRATE_ON_START === "true") {
  await migrateOnStart(pool, { dir: "migrations" });
  const swept = await sweepExpiredSessions(pool);
  console.log(`maintenance: swept ${swept} expired auth session(s)`);
  const captures = await sweepExpiredCaptures(pool);
  console.log(`maintenance: swept ${captures} expired session capture(s)`);
  await sweepExpiredInviteRequests(pool);
}

// Reads DISCUSSIONS_REPO/DISCUSSIONS_TOKEN/DISCUSSIONS_CATEGORY -- unset (any of the
// three) means the feature is off, not a startup failure (discussions/registry.ts).
const discussionForum = loadDiscussionForum();

// Which content sources a deployment runs on -- including the bootstrap snapshot that keeps
// unbuildable content from bricking the boot -- lives in `deployment.ts`, where a test can
// assert it. This file's job is the environment and the socket.
const app = await buildApp(
  pool,
  deploymentConfig(pool, {
    siteUrl,
    apiUrl,
    previewOrigins,
    discussionForum,
    sessionCacheLimit,
    backupRetentionDays,
    captureRetentionDays,
    ledgerDatabaseUrl,
    contentRefreshSecret,
    inviteRequests,
  }),
);

await app.listen({ port, host: "0.0.0.0" });

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    void app.close().then(() => pool.end());
  });
}
