import { createHash, randomUUID } from "node:crypto";
import { BlockList } from "node:net";
import cookie from "@fastify/cookie";
import Fastify, { type FastifyInstance } from "fastify";
import { Pool } from "pg";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  inviteClientAddress,
  sweepExpiredInviteRequests,
} from "../invite-requests.js";
import { registerInviteRequestRoutes } from "./invite-requests.js";

const intake = "/api/invite-requests";
const queue = "/api/admin/invite-requests";
const owner = {
  provider: "members",
  subject: "invite-reviewer",
  intakeEnabled: true,
};
const operationId = "r-0123456789abcdef01234567";

async function makeApp(pool: Pool, config = owner) {
  const app = Fastify();
  await app.register(cookie);
  registerInviteRequestRoutes(app, pool, config);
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

    function submit(email: unknown) {
      return app.inject({ method: "POST", url: intake, payload: { email } });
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
      ).toEqual([{ email: "person@example.test", status: "pending" }]);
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
        status: "pending",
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
        "insert into invite_requests (email, created_at, updated_at) values ('old@example.test', now() - interval '31 days', now() - interval '31 days')",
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

    it("lets only the configured owner reconcile the Platform operation", async () => {
      await submit("player@example.test");
      const reviewer = await session(owner.subject, "admin");
      const otherAdmin = await session("unrelated-administrator", "admin");
      const getQueue = (headers: { cookie: string }) =>
        app.inject({ method: "GET", url: queue, headers });
      expect((await getQueue(otherAdmin)).statusCode).toBe(403);

      const list = await getQueue(reviewer);
      expect(list.statusCode).toBe(200);
      expect(list.headers["cache-control"]).toBe("no-store");
      const { id } = list.json().requests[0];
      const review = (
        headers: { cookie: string },
        action: string,
        revision: number,
        operation?: string,
      ) =>
        app.inject({
          method: "POST",
          url: `${queue}/${id}`,
          headers,
          payload: {
            action,
            revision,
            ...(operation && { operationId: operation }),
          },
        });
      expect((await review(otherAdmin, "start", 0)).statusCode).toBe(403);
      const claims = await Promise.all([
        review(reviewer, "start", 0),
        review(reviewer, "start", 0),
      ]);
      expect(claims.map(({ statusCode }) => statusCode).sort()).toEqual([
        200, 409,
      ]);
      expect((await review(reviewer, "accept", 1)).statusCode).toBe(409);
      expect(
        (await review(reviewer, "record", 1, operationId)).statusCode,
      ).toBe(200);
      expect((await review(reviewer, "accept", 2)).statusCode).toBe(200);
      expect((await getQueue(reviewer)).json().requests).toMatchObject([
        {
          status: "mail_accepted",
          platformOperationId: operationId,
          revision: 3,
        },
      ]);
      await pool.query(
        "update players set role = 'player' where player_id = $1",
        [players[0]],
      );
      expect((await getQueue(reviewer)).statusCode).toBe(403);
    });
  },
);
