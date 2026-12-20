import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { InviteRequestsConfig } from "../invite-requests.js";
import type { MailMessage } from "../mail/mailer.js";
import { alertText, sendInviteAlert } from "./alerts.js";

const siteUrl = "https://adventures.example.test";
const hook = "https://discord.com/api/webhooks/123456789012345678/token_1";

describe("alert text", () => {
  it("counts, links to the queue and names nobody", () => {
    const one = alertText(1, "https://x.test/?admin#invite-requests");
    expect(one.subject).toBe("SubZeroDev Adventures: 1 invite request waiting");
    expect(one.text).toContain("https://x.test/?admin#invite-requests");
    expect(alertText(3, "l").subject).toContain("3 invite requests waiting");
    expect(alertText(3, "l").discord).toContain(
      "3 invite requests are waiting",
    );
  });
});

describe.skipIf(!process.env.DATABASE_URL)(
  "invite alerts on PostgreSQL",
  () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const sent: MailMessage[] = [];
    const posts: { url: string; body: { content: string } }[] = [];
    let mailFails = false;
    let hookFails = false;
    const warnings: string[] = [];
    const warn = (message: string) => warnings.push(message);
    const config: InviteRequestsConfig = {
      provider: "members",
      subject: "owner",
      intakeEnabled: true,
      mailer: {
        async send(message) {
          if (mailFails) throw new Error("smtp refused");
          sent.push(message);
        },
      },
      notify: { email: "owner@example.test", discordWebhook: hook },
    };

    async function pending(email: string) {
      await pool.query(
        `insert into invite_requests (email, confirm_token_hash, confirm_expires_at, status)
       values ($1, $1, now() + interval '1 day', 'pending')`,
        [email],
      );
    }
    const alert = () => sendInviteAlert(pool, config, siteUrl, warn);

    beforeEach(async () => {
      sent.length = 0;
      posts.length = 0;
      warnings.length = 0;
      mailFails = false;
      hookFails = false;
      await pool.query("truncate invite_requests restart identity");
      await pool.query("update invite_alert_state set last_sent_at = null");
      vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
        posts.push({ url, body: JSON.parse(init.body) });
        return { ok: !hookFails, status: hookFails ? 500 : 204 };
      });
    });
    afterEach(() => vi.unstubAllGlobals());
    afterAll(() => pool.end());

    it("sends nothing while the queue is empty", async () => {
      await alert();
      expect(sent).toHaveLength(0);
      expect(posts).toHaveLength(0);
    });

    it("tells the owner by email and Discord, with a link and no requester address", async () => {
      await pending("someone@example.test");
      await alert();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatchObject({ to: "owner@example.test" });
      expect(sent[0]!.text).toContain(`${siteUrl}/?admin#invite-requests`);
      expect(posts).toHaveLength(1);
      expect(posts[0]!.url).toBe(hook);
      expect(posts[0]!.body).toMatchObject({
        allowed_mentions: { parse: [] },
      });
      expect(JSON.stringify([sent, posts])).not.toContain("someone@");
    });

    it("sends at most one notice an hour and the next tick carries what it held back", async () => {
      await pending("a@example.test");
      await alert();
      await pending("b@example.test");
      await alert();
      expect(sent).toHaveLength(1);

      await pool.query(
        "update invite_alert_state set last_sent_at = now() - interval '61 minutes'",
      );
      await alert();
      await alert();
      expect(sent).toHaveLength(2);
      expect(sent[1]!.subject).toContain("2 invite requests waiting");
      expect(posts).toHaveLength(2);
    });

    it("lets two callers race and still sends one notice", async () => {
      await pending("a@example.test");
      await Promise.all([alert(), alert(), alert()]);
      expect(sent).toHaveLength(1);
      expect(posts).toHaveLength(1);
    });

    it("counts as sent when one channel got through", async () => {
      await pending("a@example.test");
      hookFails = true;
      await alert();
      expect(sent).toHaveLength(1);
      expect(warnings).toEqual(["invite alert delivery failed"]);
      await alert();
      expect(sent).toHaveLength(1);
    });

    it("gives the claim back when every channel fails, so the next tick retries", async () => {
      await pending("a@example.test");
      mailFails = true;
      hookFails = true;
      await alert();
      expect(sent).toHaveLength(0);
      mailFails = false;
      hookFails = false;
      await alert();
      expect(sent).toHaveLength(1);
      // The failed attempt posted too, so the retry is the second.
      expect(posts).toHaveLength(2);
    });

    it("never throws when the database is unreachable", async () => {
      const broken = new Pool({
        connectionString: "postgres://x@127.0.0.1:1/x",
      });
      await expect(
        sendInviteAlert(broken, config, siteUrl, warn),
      ).resolves.toBeUndefined();
      expect(warnings).toContain("invite alert claim failed");
      await broken.end();
    });
  },
);
