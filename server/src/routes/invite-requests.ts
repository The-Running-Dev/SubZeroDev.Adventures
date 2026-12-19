import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  canManageInviteRequests,
  inviteClientAddress,
  type InviteRequestsConfig,
} from "../invite-requests.js";
import { guardPrincipal } from "../principal.js";

const intake = "/api/invite-requests";
const queue = "/api/admin/invite-requests";
const pageSize = 25;
const hourlyClientLimit = 8;
const hourlyTotalLimit = 600;
const operationIdPattern = /^r-[a-f0-9]{24}$/;
const emailPattern =
  /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

const error = (code: string) => ({
  error: { operation: "invite_requests", code },
});

function normalizeEmail(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const email = raw.trim().toLowerCase();
  const local = email.split("@", 1)[0]!;
  if (
    email.length <= 254 &&
    local.length <= 64 &&
    !local.startsWith(".") &&
    !local.endsWith(".") &&
    !local.includes("..") &&
    emailPattern.test(email)
  )
    return email;
}

function integer(raw: unknown): number | undefined {
  if (typeof raw !== "string" || !/^\d{1,10}$/.test(raw)) return undefined;
  const value = Number(raw);
  if (value > 0 && value <= 2147483647) return value;
}

export function registerInviteRequestRoutes(
  app: FastifyInstance,
  pool: Pool,
  config: InviteRequestsConfig | undefined,
): void {
  app.post<{ Body: { email?: unknown } | undefined }>(
    intake,
    {
      bodyLimit: 1024,
      errorHandler: (failure, _request, reply) => {
        // JSON parser diagnostics can contain the submitted address.
        if (failure instanceof SyntaxError)
          return reply.code(400).send(error("invalid_email"));
        return reply
          .code(failure.statusCode ?? 500)
          .send(error("intake_unavailable"));
      },
    },
    async (request, reply) => {
      if (!config?.intakeEnabled)
        return reply.code(503).send(error("not_configured"));
      const email = normalizeEmail(request.body?.email);
      if (!email) return reply.code(400).send(error("invalid_email"));

      // Admission and insertion share a statement. Failed writes spend no budget
      // and concurrent submissions share the PostgreSQL counter and unique index.
      let budget: { allowed: boolean; retryAfter: number };
      try {
        const { rows } = await pool.query<typeof budget>(
          `with client_budget as (
             insert into invite_request_intake (window_start, bucket, count)
             values (date_trunc('hour', now()), 'client:' || host($2::inet), 1)
             on conflict (window_start, bucket) do update
               set count = invite_request_intake.count + 1
               where invite_request_intake.count < $3
             returning 1
           ), total_budget as (
             insert into invite_request_intake (window_start, bucket, count)
             select date_trunc('hour', now()), 'total', 1 from client_budget
             on conflict (window_start, bucket) do update
               set count = invite_request_intake.count + 1
               where invite_request_intake.count < $4
             returning 1
           ), recorded as (
             insert into invite_requests (email)
             select $1 from total_budget
             on conflict (email) where status in ('pending', 'reviewing') do update
               set id = default,
                   status = 'pending',
                   platform_operation_id = null,
                   revision = 0,
                   created_at = now(),
                   updated_at = now()
               where invite_requests.updated_at <= now() - interval '30 days'
           )
           select exists (select 1 from total_budget) as allowed,
             ceil(extract(epoch from date_trunc('hour', now()) + interval '1 hour' - now()))::integer as "retryAfter"`,
          [
            email,
            inviteClientAddress(request, config.trustedProxy),
            hourlyClientLimit,
            hourlyTotalLimit,
          ],
        );
        budget = rows[0]!;
      } catch {
        request.log.error("Invite request intake write failed");
        return reply.code(503).send(error("intake_unavailable"));
      }

      if (!budget.allowed) {
        return reply
          .header("Retry-After", budget.retryAfter)
          .code(429)
          .send(error("rate_limited"));
      }
      return reply.code(202).send({ ok: true });
    },
  );

  const owner = guardPrincipal(
    pool,
    (principal) =>
      config !== undefined && canManageInviteRequests(pool, config, principal),
    error("forbidden").error,
  );

  app.get<{ Querystring: { before?: string } }>(
    queue,
    { preHandler: owner },
    async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const raw = request.query.before;
      const before = raw === undefined ? null : integer(raw);
      if (before === undefined)
        return reply.code(400).send(error("invalid_cursor"));

      const { rows } = await pool.query<{ id: number }>(
        `select id, email, status, revision, created_at as "createdAt",
                platform_operation_id as "platformOperationId"
         from invite_requests
         where ($1::integer is null or id < $1)
           and updated_at > now() - interval '30 days'
         order by id desc limit $2`,
        [before, pageSize + 1],
      );
      const requests = rows.slice(0, pageSize);
      return {
        requests,
        next: rows.length > pageSize ? requests.at(-1)!.id : null,
      };
    },
  );

  app.post<{
    Params: { id: string };
    Body:
      | { revision?: unknown; action?: unknown; operationId?: unknown }
      | undefined;
  }>(
    `${queue}/:id`,
    { preHandler: owner, bodyLimit: 1024 },
    async (request, reply) => {
      const id = integer(request.params.id);
      const { revision, action, operationId } = request.body ?? {};
      if (
        id === undefined ||
        typeof revision !== "number" ||
        !Number.isInteger(revision) ||
        revision < 0 ||
        revision >= 2147483647 ||
        (action !== "start" &&
          action !== "record" &&
          action !== "accept" &&
          action !== "close") ||
        (action === "record"
          ? typeof operationId !== "string" ||
            !operationIdPattern.test(operationId)
          : operationId !== undefined)
      )
        return reply.code(400).send(error("invalid_review"));

      try {
        const { rowCount } = await pool.query(
          `update invite_requests
           set status = case $3
               when 'start' then 'reviewing'
               when 'accept' then 'mail_accepted'
               when 'close' then 'closed'
               else status
             end,
             platform_operation_id = coalesce($4, platform_operation_id),
             revision = revision + 1,
             updated_at = now()
           where id = $1 and revision = $2
             and updated_at > now() - interval '30 days'
             and (
               ($3 = 'start' and status = 'pending')
               or ($3 = 'record' and status = 'reviewing' and platform_operation_id is null)
               or ($3 = 'accept' and status = 'reviewing' and platform_operation_id is not null)
               or ($3 = 'close' and status in ('pending', 'reviewing'))
             )`,
          [id, revision, action, operationId ?? null],
        );
        if (rowCount === 0)
          return reply.code(409).send(error("review_conflict"));
      } catch (failure) {
        if ((failure as { code?: string }).code === "23505") {
          return reply.code(409).send(error("operation_already_recorded"));
        }
        request.log.error("Invite request review write failed");
        return reply.code(503).send(error("review_unavailable"));
      }
      return { ok: true };
    },
  );
}
