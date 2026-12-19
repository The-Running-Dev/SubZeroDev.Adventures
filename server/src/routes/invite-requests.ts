import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";
import {
  CONFIRMATION_HOURS,
  canManageInviteRequests,
  inviteClientAddress,
  type InviteRequestsConfig,
} from "../invite-requests.js";
import { guardPrincipal } from "../principal.js";

const intake = "/api/invite-requests";
const confirm = "/api/invite-requests/confirm";
const queue = "/api/admin/invite-requests";
const pageSize = 25;
const hourlyClientLimit = 8;
const hourlyTotalLimit = 600;
const operationIdPattern = /^r-[a-f0-9]{24}$/;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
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

const hashToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

type Locale = "en" | "bg";

function confirmationMail(locale: Locale, link: string) {
  return locale === "bg"
    ? {
        subject: "Потвърди заявката си за покана за SubZeroDev Adventures",
        text: [
          "Някой, вероятно ти, заяви покана за SubZeroDev Adventures с този имейл адрес.",
          "",
          `Потвърди заявката в рамките на ${CONFIRMATION_HOURS} часа:`,
          link,
          "",
          "Ако не си я заявявал ти, не прави нищо. Заявката ще бъде изтрита и няма да получиш повече писма за нея.",
        ].join("\n"),
      }
    : {
        subject: "Confirm your SubZeroDev Adventures invite request",
        text: [
          "Someone, probably you, asked for a SubZeroDev Adventures invitation for this email address.",
          "",
          `Confirm the request within ${CONFIRMATION_HOURS} hours:`,
          link,
          "",
          "If it wasn't you, do nothing. The request will be deleted and you won't get any more email about it.",
        ].join("\n"),
      };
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
  siteUrl: string,
): void {
  app.post<{ Body: { email?: unknown; locale?: unknown } | undefined }>(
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
      const mailer = config?.intakeEnabled ? config.mailer : undefined;
      if (!config || !mailer)
        return reply.code(503).send(error("not_configured"));
      const email = normalizeEmail(request.body?.email);
      if (!email) return reply.code(400).send(error("invalid_email"));
      const locale: Locale = request.body?.locale === "bg" ? "bg" : "en";
      const token = randomBytes(32).toString("base64url");
      const tokenHash = hashToken(token);

      // Admission and insertion share a statement. Failed writes spend no budget
      // and concurrent submissions share the PostgreSQL counter and unique index.
      // An IPv6 caller is counted per /64, the block one subscriber usually holds.
      // A confirmation is mailed only for a new row, or one renewed after its link or
      // the request itself expired, so one address gets at most one message a day.
      let budget: {
        allowed: boolean;
        recordedId: number | null;
        retryAfter: number;
      };
      try {
        const { rows } = await pool.query<typeof budget>(
          `with client_budget as (
             insert into invite_request_intake (window_start, bucket, count)
             values (date_trunc('hour', now()), 'client:' || case
               when family($2::inet) = 6 then network(set_masklen($2::inet, 64))::text
               else host($2::inet)
             end, 1)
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
             insert into invite_requests (email, confirm_token_hash, confirm_expires_at)
             select $1, $5, now() + make_interval(hours => $6::integer) from total_budget
             on conflict (email) where status in ('unconfirmed', 'pending', 'reviewing') do update
               set id = default,
                   status = 'unconfirmed',
                   confirm_token_hash = excluded.confirm_token_hash,
                   confirm_expires_at = excluded.confirm_expires_at,
                   platform_operation_id = null,
                   revision = 0,
                   created_at = now(),
                   updated_at = now()
               where invite_requests.updated_at <= now() - interval '30 days'
                  or (invite_requests.status = 'unconfirmed'
                      and invite_requests.confirm_expires_at <= now())
             returning id
           )
           select exists (select 1 from total_budget) as allowed,
             (select id from recorded) as "recordedId",
             ceil(extract(epoch from date_trunc('hour', now()) + interval '1 hour' - now()))::integer as "retryAfter"`,
          [
            email,
            inviteClientAddress(request, config.trustedProxy),
            hourlyClientLimit,
            hourlyTotalLimit,
            tokenHash,
            CONFIRMATION_HOURS,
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

      if (budget.recordedId !== null) {
        const link = new URL("/request-invite/confirm", siteUrl);
        link.hash = token;
        try {
          await mailer.send({
            to: email,
            ...confirmationMail(locale, link.toString()),
          });
        } catch {
          // Expire the link nobody received, so a retry renews the request at once
          // instead of waiting out the day.
          await pool
            .query(
              `update invite_requests set confirm_expires_at = now()
               where id = $1 and confirm_token_hash = $2 and status = 'unconfirmed'`,
              [budget.recordedId, tokenHash],
            )
            .catch(() => undefined);
          request.log.error("Invite request confirmation mail failed");
          return reply.code(503).send(error("intake_unavailable"));
        }
      }
      return reply.code(202).send({ ok: true });
    },
  );

  app.post<{ Body: { token?: unknown } | undefined }>(
    confirm,
    {
      bodyLimit: 1024,
      errorHandler: (failure, _request, reply) => {
        // Parser diagnostics can contain the token.
        if (failure instanceof SyntaxError)
          return reply.code(400).send(error("invalid_token"));
        return reply
          .code(failure.statusCode ?? 500)
          .send(error("intake_unavailable"));
      },
    },
    async (request, reply) => {
      if (!config) return reply.code(503).send(error("not_configured"));
      const token = request.body?.token;
      if (typeof token !== "string" || !tokenPattern.test(token))
        return reply.code(400).send(error("invalid_token"));
      const hash = hashToken(token);
      try {
        // Both subqueries read the statement's snapshot: the first confirms, the second
        // answers a repeat click on a link that already confirmed.
        const { rows } = await pool.query<{ ok: boolean }>(
          `with confirmed as (
             update invite_requests
             set status = 'pending', updated_at = now()
             where confirm_token_hash = $1
               and status = 'unconfirmed'
               and confirm_expires_at > now()
             returning 1
           )
           select exists (select 1 from confirmed)
             or exists (
               select 1 from invite_requests
               where confirm_token_hash = $1 and status <> 'unconfirmed'
             ) as ok`,
          [hash],
        );
        if (!rows[0]?.ok) return reply.code(400).send(error("invalid_token"));
      } catch {
        request.log.error("Invite request confirmation write failed");
        return reply.code(503).send(error("intake_unavailable"));
      }
      return { ok: true };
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
           and status <> 'unconfirmed'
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
               or ($3 = 'record' and status = 'reviewing')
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
