/**
 * Guards the wiring issue #53 was about: the deployed process must hand `buildApp` a
 * bootstrap source, and that source must be able to produce a real, playable catalog.
 *
 * Both halves matter and neither implies the other. `app.ts` and `content-cell.ts` both
 * documented a snapshot fallback that `index.ts` had simply never passed, so a single
 * unbuildable campaign in the published content aborted the boot before the port was bound
 * -- with the admin API that could have removed it never coming up. A `bootstrapSource`
 * that is merely *present* but points at content the image does not carry would fail the
 * same way, one line later, so this loads it and builds a catalog out of it for real.
 *
 * No `DATABASE_URL` needed: nothing here queries Postgres. `routes/admin.test.ts`'s
 * "boots on the snapshot" case covers the end-to-end recovery against a live database.
 */
import { describe, expect, it } from "vitest";
import type { Pool } from "pg";
import { buildCatalog } from "../../shared/campaign-registry.js";
import {
  createBootstrapCampaignSource,
  DEFAULT_SESSION_CACHE_LIMIT,
  deploymentConfig,
  parseBackupRetentionDays,
  parseCaptureRetentionDays,
  parseContentRefreshSecret,
  parseInviteRequestsConfig,
  parseSessionCacheLimit,
} from "./deployment.js";
import { DEFAULT_CAPTURE_RETENTION_DAYS } from "./captures/store.js";

// `createMultiSourceCampaignSource` only stores the pool for a later query; nothing in
// `deploymentConfig` touches it, and asserting on the config must not need a database.
const noPool = {} as Pool;

describe("invite requests configuration", () => {
  it("allows an owner to manage the queue before public intake is enabled", () => {
    expect(parseInviteRequestsConfig(undefined, undefined)).toBeUndefined();
    expect(
      parseInviteRequestsConfig("members:reviewer", "false"),
    ).toMatchObject({
      provider: "members",
      subject: "reviewer",
      intakeEnabled: false,
    });
  });
  it("rejects incomplete owner identity and invalid forwarding configuration", () => {
    expect(() => parseInviteRequestsConfig(undefined, "true")).toThrow(
      "INVITE_REQUESTS_OWNER",
    );
    expect(() =>
      parseInviteRequestsConfig("members:reviewer", "true", "0.0.0.0/0"),
    ).toThrow("INVITE_REQUESTS_PROXY_CIDR");
  });
});

describe("invite alert targets", () => {
  const hook =
    "https://discord.com/api/webhooks/123456789012345678/abc_DEF-123";
  it("reads an email and a Discord webhook, and none by default", () => {
    expect(
      parseInviteRequestsConfig("members:reviewer", "false")?.notify,
    ).toBeUndefined();
    expect(
      parseInviteRequestsConfig(
        "members:reviewer",
        "false",
        undefined,
        " owner@example.test ",
        hook,
      )?.notify,
    ).toEqual({ email: "owner@example.test", discordWebhook: hook });
  });
  it("refuses an address or URL that is not what it claims to be", () => {
    expect(() =>
      parseInviteRequestsConfig("members:r", "false", undefined, "nope"),
    ).toThrow("INVITE_REQUESTS_NOTIFY_EMAIL");
    for (const url of [
      "http://discord.com/api/webhooks/1/x",
      "https://evil.example/api/webhooks/1/x",
      "https://discord.com.evil.example/api/webhooks/1/x",
      "https://discord.com/api/webhooks/1/x?redirect=1",
    ])
      expect(() =>
        parseInviteRequestsConfig("members:r", "false", undefined, "", url),
      ).toThrow("INVITE_REQUESTS_DISCORD_WEBHOOK");
  });
});

describe("deploymentConfig", () => {
  it("passes a bootstrap source, so unbuildable published content cannot brick the boot", () => {
    const config = deploymentConfig(noPool, {
      siteUrl: "https://example.invalid",
      apiUrl: "https://api.example.invalid",
      previewOrigins: [],
      discussionForum: undefined,
      sessionCacheLimit: DEFAULT_SESSION_CACHE_LIMIT,
      backupRetentionDays: 7,
      captureRetentionDays: DEFAULT_CAPTURE_RETENTION_DAYS,
      ledgerDatabaseUrl: undefined,
    });

    expect(config.bootstrapSource).toBeDefined();
    expect(config.campaignSource).toBeDefined();
  });

  it("passes the session cache limit through, so the deployed store is bounded", () => {
    const config = deploymentConfig(noPool, {
      siteUrl: "https://example.invalid",
      apiUrl: "https://api.example.invalid",
      previewOrigins: [],
      discussionForum: undefined,
      sessionCacheLimit: 250,
      backupRetentionDays: 7,
      captureRetentionDays: 12,
      ledgerDatabaseUrl: undefined,
    });

    expect(config.sessionCacheLimit).toBe(250);
    expect(config.captureRetentionDays).toBe(12);
  });

  it("passes the content refresh secret through, so the publisher's trigger is on", () => {
    const secret = "0123456789abcdef0123456789abcdef";
    const config = deploymentConfig(noPool, {
      siteUrl: "https://example.invalid",
      apiUrl: "https://api.example.invalid",
      previewOrigins: [],
      discussionForum: undefined,
      sessionCacheLimit: DEFAULT_SESSION_CACHE_LIMIT,
      backupRetentionDays: 7,
      captureRetentionDays: DEFAULT_CAPTURE_RETENTION_DAYS,
      ledgerDatabaseUrl: undefined,
      contentRefreshSecret: secret,
    });

    expect(config.contentRefreshSecret).toBe(secret);
  });

  it("always passes a ledger and the backup retention, so neither falls to a test default", async () => {
    const config = deploymentConfig(noPool, {
      siteUrl: "https://example.invalid",
      apiUrl: "https://api.example.invalid",
      previewOrigins: [],
      discussionForum: undefined,
      sessionCacheLimit: DEFAULT_SESSION_CACHE_LIMIT,
      backupRetentionDays: 14,
      captureRetentionDays: DEFAULT_CAPTURE_RETENTION_DAYS,
      ledgerDatabaseUrl: undefined,
    });

    expect(config.backupRetentionDays).toBe(14);
    // Unset is a ledger that cannot be reached -- never the in-memory one `buildApp`
    // defaults to, which a restart would empty.
    await expect(config.ledger!.since(0)).rejects.toThrow();
  });
});

describe("parseBackupRetentionDays", () => {
  it("accepts a whole number of days up to 30", () => {
    expect(parseBackupRetentionDays("0")).toBe(0);
    expect(parseBackupRetentionDays(" 7 ")).toBe(7);
    expect(parseBackupRetentionDays("30")).toBe(30);
  });

  it.each([undefined, "", "  ", "-1", "1.5", "7d", "abc", "1e1"])(
    "refuses %s at startup",
    (raw) => {
      expect(() => parseBackupRetentionDays(raw)).toThrow(
        /BACKUP_RETENTION_DAYS must be a whole number/,
      );
    },
  );

  it("refuses more than 30, the supported maximum", () => {
    expect(() => parseBackupRetentionDays("31")).toThrow(/at most 30/);
    expect(() => parseBackupRetentionDays("365")).toThrow(/at most 30/);
  });
});

describe("parseSessionCacheLimit", () => {
  it("defaults when unset or blank", () => {
    expect(parseSessionCacheLimit(undefined)).toBe(DEFAULT_SESSION_CACHE_LIMIT);
    expect(parseSessionCacheLimit("")).toBe(DEFAULT_SESSION_CACHE_LIMIT);
    expect(parseSessionCacheLimit("  ")).toBe(DEFAULT_SESSION_CACHE_LIMIT);
  });

  it("accepts a positive whole number", () => {
    expect(parseSessionCacheLimit("1")).toBe(1);
    expect(parseSessionCacheLimit(" 250 ")).toBe(250);
  });

  it.each(["0", "-1", "1.5", "1e3", "abc", "0x10", "9007199254740992"])(
    "refuses %s at startup",
    (raw) => {
      expect(() => parseSessionCacheLimit(raw)).toThrow(/SESSION_CACHE_LIMIT/);
    },
  );
});

describe("parseCaptureRetentionDays", () => {
  it("defaults to 30 days when unset or blank", () => {
    expect(DEFAULT_CAPTURE_RETENTION_DAYS).toBe(30);
    expect(parseCaptureRetentionDays(undefined)).toBe(30);
    expect(parseCaptureRetentionDays("  ")).toBe(30);
  });

  it("accepts a positive whole number of days", () => {
    expect(parseCaptureRetentionDays("1")).toBe(1);
    expect(parseCaptureRetentionDays(" 90 ")).toBe(90);
    expect(parseCaptureRetentionDays("3650")).toBe(3650);
  });

  it.each(["0", "-1", "1.5", "7d", "1e1", "3651"])(
    "refuses %s at startup",
    (raw) => {
      expect(() => parseCaptureRetentionDays(raw)).toThrow(
        /CAPTURE_RETENTION_DAYS/,
      );
    },
  );
});

describe("parseContentRefreshSecret", () => {
  it("is off when unset or blank", () => {
    expect(parseContentRefreshSecret(undefined)).toBeUndefined();
    expect(parseContentRefreshSecret("")).toBeUndefined();
    expect(parseContentRefreshSecret("   ")).toBeUndefined();
  });

  it("accepts 32 characters or more, trimmed", () => {
    const secret = "0123456789abcdef0123456789abcdef";
    expect(parseContentRefreshSecret(secret)).toBe(secret);
    expect(parseContentRefreshSecret(` ${secret}x `)).toBe(`${secret}x`);
  });

  it.each(["x", "short-secret", "0123456789abcdef0123456789abcde"])(
    "refuses %s at startup",
    (raw) => {
      expect(() => parseContentRefreshSecret(raw)).toThrow(
        /CONTENT_REFRESH_SECRET must be at least 32 characters/,
      );
    },
  );
});

describe("createBootstrapCampaignSource", () => {
  it("loads the committed snapshot and it builds a valid catalog", async () => {
    const { campaigns, extensions } =
      await createBootstrapCampaignSource().load();

    expect(campaigns.length).toBeGreaterThan(0);
    const catalog = buildCatalog(campaigns, extensions);
    expect(catalog.all.length).toBe(campaigns.length);
  });
});
