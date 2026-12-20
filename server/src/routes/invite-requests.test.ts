import { createHash, randomUUID } from "node:crypto";
import { BlockList } from "node:net";
import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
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
import {
  inviteClientAddress,
  sweepExpiredInviteRequests,
} from "../invite-requests.js";
import {
  PlatformInviteError,
  type PlatformInviteState,
} from "../invites/platform.js";
import type { InviteRequestsConfig } from "../invite-requests.js";
import type { MailMessage } from "../mail/mailer.js";
import { registerInviteRequestRoutes } from "./invite-requests.js";

const intake = "/api/invite-requests";
const confirmPath = "/api/invite-requests/confirm";
const siteUrl = "https://adventures.example.test";
const sent: MailMessage[] = [];
let mailFails = false;
const mailer = {
  async send(message: MailMessage) {
    if (mailFails) throw new Error("smtp refused");
    sent.push(message);
  },
};
const queue = "/api/admin/invite-requests";
const operationId = "r-0123456789abcdef01234567";

/** Platform's invitation service as the queue sees it: one invitation per key, as the real one keeps. */
const platform = {
  calls: [] as string[],
  invitations: new Map<string, string>(),
  failNext: undefined as PlatformInviteError | undefined,
  nextState: "invited" as PlatformInviteState,
  reset() {
    this.calls.length = 0;
    this.invitations.clear();
    this.failNext = undefined;
    this.nextState = "invited";
  },
  take() {
    const failure = this.failNext;
    this.failNext = undefined;
    if (failure) throw failure;
  },
  async start(key: string, email: string) {
    this.calls.push(`start ${key} ${email}`);
    this.take();
    // Long enough that a second click claims while the first is still waiting on Platform.
    await new Promise((resolve) => setTimeout(resolve, 50));
    this.invitations.set(key, email);
    const state = this.nextState;
    this.nextState = "invited";
    return { operation: operationId, state, username: email.split("@")[0]! };
  },
  async resend(key: string) {
    this.calls.push(`resend ${key}`);
    this.take();
    return { operation: operationId, state: "invited" as const };
  },
};
const owner: InviteRequestsConfig = {
  provider: "members",
  subject: "invite-reviewer",
  intakeEnabled: true,
  mailer,
  platform,
};

async function makeApp(pool: Pool, config = owner) {
  const app = Fastify();
  await app.register(cookie);
  registerInviteRequestRoutes(app, pool, config, siteUrl);
  return app;
}

it("refuses disabled intake and anonymous queue reads or writes without a database", async () => {
  const pool = new Pool();
  const app = await makeApp(pool, { ...owner, intakeEnabled: false });
  try {
    expect(
      (
        await app.inject({
          method: "POST",
          url: intake,
          payload: { email: "someone@example.test" },
        })
      ).statusCode,
    ).toBe(503);
    expect((await app.inject({ method: "GET", url: queue })).statusCode).toBe(
      403,
    );
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${queue}/1`,
          payload: { action: "start", revision: 0 },
        })
      ).statusCode,
    ).toBe(403);
  } finally {
    await app.close();
    await pool.end();
  }
});

it("uses the last forwarded address only from the configured peer network", async () => {
  const trust = new BlockList();
  trust.addSubnet("10.101.22.0", 28, "ipv4");
  const app = Fastify();
  app.get("/", (request) => ({ address: inviteClientAddress(request, trust) }));
  try {
    const headers = { "x-forwarded-for": "192.0.2.1, 198.51.100.1" };
    const throughEdge = await app.inject({
      url: "/",
      remoteAddress: "10.101.22.2",
      headers,
    });
    const direct = await app.inject({
      url: "/",
      remoteAddress: "192.0.2.8",
      headers,
    });
    expect(throughEdge.json().address).toBe("198.51.100.1");
    expect(direct.json().address).toBe("192.0.2.8");
  } finally {
    await app.close();
  }
});

describe.skipIf(!process.env.DATABASE_URL)(
  "invitation intake on PostgreSQL",
  () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    let app: FastifyInstance;
    const players: string[] = [];

    beforeEach(async () => {
      sent.length = 0;
      mailFails = false;
      platform.reset();
      await pool.query(
        "truncate invite_requests, invite_request_intake restart identity",
      );
      app = await makeApp(pool);
    });

    afterEach(async () => {
      await app?.close();
      await pool.query(
        "delete from players where player_id = any($1::uuid[])",
        [players.splice(0)],
      );
    });

    afterAll(() => pool.end());

    async function session(subject: string, role: "admin" | "player") {
      const playerId = randomUUID();
      players.push(playerId);
      await pool.query(
        "insert into players (player_id, kind, role) values ($1, 'member', $2)",
        [playerId, role],
      );
      await pool.query(
        "insert into identities (provider, subject, player_id) values ($1, $2, $3)",
        [owner.provider, subject, playerId],
      );
      const token = randomUUID();
      const hash = createHash("sha256").update(token).digest("hex");
      await pool.query(
        "insert into auth_sessions (token_hash, player_id, expires_at) values ($1, $2, now() + interval '1 hour')",
        [hash, playerId],
      );
      return { cookie: `sza_session=${token}` };
    }

    function submit(email: unknown, remoteAddress?: string) {
      return app.inject({
        method: "POST",
        url: intake,
        payload: { email },
        ...(remoteAddress && { remoteAddress }),
      });
    }

    function tokenFrom(message: MailMessage | undefined) {
      const link = /https:\/\/\S+/.exec(message?.text ?? "")?.[0] ?? "";
      expect(link.startsWith(`${siteUrl}/request-invite/confirm#`)).toBe(true);
      return new URL(link).hash.slice(1);
    }

    function confirmToken(token: unknown) {
      return app.inject({
        method: "POST",
        url: confirmPath,
        payload: { token },
      });
    }

    it("normalizes concurrent dupes and never mints a guest for intake", async () => {
      const before = await pool.query("select count(*) from players");
      const replies = await Promise.all([
        submit(" Person@Example.Test "),
        submit("person@example.test"),
        submit("PERSON@EXAMPLE.TEST"),
      ]);
      for (const reply of replies) {
        expect(reply.statusCode).toBe(202);
        expect(reply.json()).toEqual({ ok: true });
        expect(reply.headers["set-cookie"]).toBeUndefined();
      }
      const invalid = await submit(false);
      expect(invalid.statusCode).toBe(400);
      expect((await pool.query("select count(*) from players")).rows).toEqual(
        before.rows,
      );
      expect(
        (await pool.query("select email, status from invite_requests")).rows,
      ).toEqual([{ email: "person@example.test", status: "unconfirmed" }]);
      expect(sent.map(({ to }) => to)).toEqual(["person@example.test"]);
    });

    it("lists a request only after its emailed link confirms it", async () => {
      expect((await submit("confirm@example.test")).statusCode).toBe(202);
      const reviewer = await session(owner.subject, "admin");
      const listed = async () =>
        (
          await app.inject({ method: "GET", url: queue, headers: reviewer })
        ).json().requests;
      expect(await listed()).toEqual([]);

      const token = tokenFrom(sent[0]);
      expect((await confirmToken("x".repeat(43))).statusCode).toBe(400);
      expect((await confirmToken(42)).statusCode).toBe(400);
      expect((await confirmToken(token)).statusCode).toBe(200);
      // A second click on the same link still answers that it is confirmed.
      expect((await confirmToken(token)).statusCode).toBe(200);
      expect(await listed()).toMatchObject([
        { email: "confirm@example.test", status: "pending", revision: 0 },
      ]);
    });

    it("alerts the owner when a request confirms, counts the badge, and keeps the badge owner-only", async () => {
      const alerts: MailMessage[] = [];
      await app.close();
      app = await makeApp(pool, {
        ...owner,
        mailer: {
          async send(message) {
            if (message.to === "owner@example.test") alerts.push(message);
            else sent.push(message);
          },
        },
        notify: { email: "owner@example.test" },
      });
      await pool.query("update invite_alert_state set last_sent_at = null");
      const reviewer = await session(owner.subject, "admin");
      const other = await session("someone-else", "admin");
      const pendingPath = `${queue}/pending`;
      expect(
        (await app.inject({ method: "GET", url: pendingPath })).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "GET",
            url: pendingPath,
            headers: other,
          })
        ).statusCode,
      ).toBe(403);
      const count = async () =>
        (
          await app.inject({
            method: "GET",
            url: pendingPath,
            headers: reviewer,
          })
        ).json();

      await submit("alert@example.test");
      expect(await count()).toEqual({ pending: 0 });
      expect(alerts).toHaveLength(0);

      expect((await confirmToken(tokenFrom(sent[0]))).statusCode).toBe(200);
      expect(await count()).toEqual({ pending: 1 });
      await vi.waitFor(() => expect(alerts).toHaveLength(1));
      expect(alerts[0]!.text).toContain(`${siteUrl}/?admin#invite-requests`);
      expect(alerts[0]!.text).not.toContain("alert@example.test");
    });

    it("mails one link a day per address and renews it once it expires", async () => {
      await submit("daily@example.test");
      await submit("daily@example.test");
      expect(sent).toHaveLength(1);
      const first = tokenFrom(sent[0]);

      await pool.query(
        "update invite_requests set confirm_expires_at = now() - interval '1 second'",
      );
      expect((await confirmToken(first)).statusCode).toBe(400);
      await submit("daily@example.test");
      expect(sent).toHaveLength(2);
      const second = tokenFrom(sent[1]);
      expect(second).not.toBe(first);
      expect((await confirmToken(second)).statusCode).toBe(200);

      // A confirmed request is not mailed again while it is open.
      await submit("daily@example.test");
      expect(sent).toHaveLength(2);
    });

    it("answers 503 when the mail fails and lets an immediate retry mail again", async () => {
      mailFails = true;
      const failed = await submit("retry@example.test");
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toEqual({
        error: { operation: "invite_requests", code: "intake_unavailable" },
      });
      mailFails = false;
      expect((await submit("retry@example.test")).statusCode).toBe(202);
      expect(sent.map(({ to }) => to)).toEqual(["retry@example.test"]);
    });

    it("counts IPv6 callers per /64 and IPv4 callers per address", async () => {
      await submit("a@example.test", "2001:db8:1:2::1");
      await submit("b@example.test", "2001:db8:1:2:ffff::9");
      await submit("c@example.test", "2001:db8:1:3::1");
      await submit("d@example.test", "::ffff:192.0.2.7");
      expect(
        (
          await pool.query(
            "select bucket, count from invite_request_intake where bucket <> 'total' order by bucket",
          )
        ).rows,
      ).toEqual([
        { bucket: "client:192.0.2.7", count: 1 },
        { bucket: "client:2001:db8:1:2::/64", count: 2 },
        { bucket: "client:2001:db8:1:3::/64", count: 1 },
      ]);
    });

    it("deletes an unconfirmed request once its link expires", async () => {
      await submit("stale@example.test");
      await pool.query(
        "update invite_requests set confirm_expires_at = now() - interval '1 second'",
      );
      await sweepExpiredInviteRequests(pool);
      expect(
        (await pool.query("select email from invite_requests")).rows,
      ).toEqual([]);
    });

    it("lets a different caller submit after a single caller reaches its limit", async () => {
      await pool.query(
        "insert into invite_request_intake values (date_trunc('hour', now()), 'client:127.0.0.1', 8)",
      );
      expect((await submit("limited@example.test")).statusCode).toBe(429);
      const admitted = await app.inject({
        method: "POST",
        url: intake,
        remoteAddress: "192.0.2.8",
        payload: { email: "independent@example.test" },
      });
      expect(admitted.statusCode).toBe(202);
    });

    it("renews an expired open request before the maintenance sweep", async () => {
      const old = await pool.query(
        "insert into invite_requests (email, status, platform_operation_id, revision, created_at, updated_at) values ('old@example.test', 'reviewing', $1, 2, now() - interval '31 days', now() - interval '31 days') returning id",
        [operationId],
      );
      expect((await submit("OLD@example.test")).statusCode).toBe(202);
      await sweepExpiredInviteRequests(pool);
      const renewed = await pool.query(
        "select id, status, platform_operation_id, revision from invite_requests",
      );
      expect(renewed.rows).toHaveLength(1);
      expect(renewed.rows[0]).toMatchObject({
        status: "unconfirmed",
        platform_operation_id: null,
        revision: 0,
      });
      expect(renewed.rows[0].id).not.toBe(old.rows[0].id);
    });

    it("applies the shared intake budget and expires requests and counters", async () => {
      await pool.query(
        "insert into invite_request_intake values (date_trunc('hour', now()), 'total', 600), (date_trunc('hour', now()) - interval '1 hour', 'client:192.0.2.8', 1)",
      );
      const blocked = await submit("someone@example.test");
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
      expect(
        (await pool.query("select email from invite_requests")).rows,
      ).toEqual([]);
      await pool.query(
        "insert into invite_requests (email, status, created_at, updated_at) values ('old@example.test', 'pending', now() - interval '31 days', now() - interval '31 days')",
      );
      await sweepExpiredInviteRequests(pool);
      expect(
        (await pool.query("select email from invite_requests")).rows,
      ).toEqual([]);
      expect(
        (
          await pool.query(
            "select bucket, count from invite_request_intake order by bucket",
          )
        ).rows,
      ).toEqual([
        { bucket: "client:127.0.0.1", count: 1 },
        { bucket: "total", count: 600 },
      ]);
    });

    function review(
      headers: { cookie: string },
      id: number,
      action: string,
      revision: number,
    ) {
      return app.inject({
        method: "POST",
        url: `${queue}/${id}`,
        headers,
        payload: { action, revision },
      });
    }

    async function confirmedRequest(email: string) {
      sent.length = 0;
      await submit(email);
      expect((await confirmToken(tokenFrom(sent[0]))).statusCode).toBe(200);
      const { rows } = await pool.query<{ id: number }>(
        "select id from invite_requests where email = $1",
        [email],
      );
      return rows[0]!.id;
    }

    it("lets only the configured owner approve, in one step through Platform", async () => {
      const id = await confirmedRequest("player@example.test");
      const reviewer = await session(owner.subject, "admin");
      const otherAdmin = await session("unrelated-administrator", "admin");
      const getQueue = (headers: { cookie: string }) =>
        app.inject({ method: "GET", url: queue, headers });
      expect((await getQueue(otherAdmin)).statusCode).toBe(403);
      const list = await getQueue(reviewer);
      expect(list.statusCode).toBe(200);
      expect(list.headers["cache-control"]).toBe("no-store");
      expect(list.json().requests[0]).toMatchObject({ id, status: "pending" });

      expect((await review(otherAdmin, id, "approve", 0)).statusCode).toBe(403);
      expect(platform.calls).toEqual([]);

      const approved = await review(reviewer, id, "approve", 0);
      expect(approved.statusCode).toBe(200);
      expect(approved.json().request).toMatchObject({
        status: "invited",
        platformState: "invited",
        platformUsername: "player",
        platformOperationId: operationId,
      });
      expect(platform.calls).toEqual([
        `start adventures-invite-${id} player@example.test`,
      ]);
      // Approving an invited request again finds nothing to claim.
      expect((await review(reviewer, id, "approve", 2)).statusCode).toBe(409);
      expect((await review(reviewer, id, "decline", 2)).statusCode).toBe(409);

      await pool.query(
        "update players set role = 'player' where player_id = $1",
        [players[0]],
      );
      expect((await getQueue(reviewer)).statusCode).toBe(403);
    });

    it("sends one invitation for a double click, whichever click reaches Platform", async () => {
      const id = await confirmedRequest("double@example.test");
      const reviewer = await session(owner.subject, "admin");
      const clicks = await Promise.all([
        review(reviewer, id, "approve", 0),
        review(reviewer, id, "approve", 0),
      ]);
      expect(clicks.map((click) => click.statusCode)).toEqual([200, 200]);
      expect(platform.calls).toHaveLength(2);
      // Every call that reached Platform used the request's one key, so Platform made one invitation.
      expect(new Set(platform.calls)).toEqual(
        new Set([`start adventures-invite-${id} double@example.test`]),
      );
      expect(platform.invitations.size).toBe(1);
      const { rows } = await pool.query(
        "select status from invite_requests where id = $1",
        [id],
      );
      expect(rows[0].status).toBe("invited");
    });

    it("keeps a request inviting when Platform does not answer, and approving again continues it", async () => {
      const id = await confirmedRequest("retry@example.test");
      const reviewer = await session(owner.subject, "admin");
      platform.failNext = new PlatformInviteError(
        undefined,
        "unreachable",
        "no answer",
      );
      const failed = await review(reviewer, id, "approve", 0);
      expect(failed.statusCode).toBe(200);
      expect(failed.json().request).toMatchObject({
        status: "inviting",
        platformDetail: "no answer",
      });
      const again = await review(reviewer, id, "approve", 0);
      expect(again.json().request).toMatchObject({
        status: "invited",
        platformDetail: null,
      });
      expect(platform.calls).toEqual([
        `start adventures-invite-${id} retry@example.test`,
        `start adventures-invite-${id} retry@example.test`,
      ]);
    });

    it("puts a request back to pending when Platform refused before starting anything", async () => {
      const id = await confirmedRequest("limited@example.test");
      const reviewer = await session(owner.subject, "admin");
      platform.failNext = new PlatformInviteError(
        429,
        "daily_limit",
        "limit reached",
      );
      const refused = await review(reviewer, id, "approve", 0);
      expect(refused.json().request).toMatchObject({
        status: "pending",
        platformDetail: "limit reached",
      });
      const revision = refused.json().request.revision;
      expect(
        (await review(reviewer, id, "approve", revision)).json().request,
      ).toMatchObject({ status: "invited" });
    });

    it("keeps a request inviting while Platform reports the email may not have gone out", async () => {
      const id = await confirmedRequest("unknown@example.test");
      const reviewer = await session(owner.subject, "admin");
      platform.nextState = "unknown";
      const first = await review(reviewer, id, "approve", 0);
      expect(first.json().request).toMatchObject({
        status: "inviting",
        platformState: "unknown",
      });
      const resent = await review(
        reviewer,
        id,
        "resend",
        first.json().request.revision,
      );
      expect(resent.json().request).toMatchObject({
        status: "invited",
        platformState: "invited",
      });
      expect(platform.calls.at(-1)).toBe(`resend adventures-invite-${id}`);
    });

    it("declines a pending request without calling Platform, and refuses to resend it", async () => {
      const id = await confirmedRequest("declined@example.test");
      const reviewer = await session(owner.subject, "admin");
      expect((await review(reviewer, id, "decline", 1)).statusCode).toBe(409);
      const declined = await review(reviewer, id, "decline", 0);
      expect(declined.json().request).toMatchObject({ status: "closed" });
      expect((await review(reviewer, id, "resend", 1)).statusCode).toBe(409);
      expect((await review(reviewer, id, "approve", 1)).statusCode).toBe(409);
      expect(platform.calls).toEqual([]);
    });

    it("answers 503 to approve without Platform configured, and still declines", async () => {
      await app.close();
      app = await makeApp(pool, { ...owner, platform: undefined });
      const id = await confirmedRequest("unconfigured@example.test");
      const reviewer = await session(owner.subject, "admin");
      expect((await review(reviewer, id, "approve", 0)).statusCode).toBe(503);
      expect((await review(reviewer, id, "decline", 0)).statusCode).toBe(200);
    });
  },
);
