import type { Pool } from "pg";
import type { InviteRequestsConfig } from "../invite-requests.js";

/** At most one notice in this window, however many requests arrive. */
export const ALERT_INTERVAL = "1 hour";

/** Discord's webhook URL shape. Anything else is refused at startup, so the server never posts
 *  to an address an operator typo or a bad paste pointed somewhere else. */
export const discordWebhookPattern =
  /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+$/;

export function alertText(waiting: number, link: string) {
  const noun = waiting === 1 ? "request is" : "requests are";
  return {
    subject: `SubZeroDev Adventures: ${waiting} invite ${waiting === 1 ? "request" : "requests"} waiting`,
    text: [
      "Hello,",
      "",
      `${waiting} invite ${noun} waiting for your review on SubZeroDev Adventures.`,
      "",
      "Open the queue to approve or decline:",
      link,
      "",
      "You get at most one of these notices an hour, and none while the queue is empty.",
    ].join("\n"),
    discord: [
      `**${waiting} invite ${noun} waiting** for review.`,
      `<${link}>`,
    ].join("\n"),
  };
}

async function postDiscord(url: string, content: string): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // Never ping anyone: the content has no user-supplied text, and this keeps it that way.
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Discord answered ${response.status}`);
}

/**
 * Tells the owner that confirmed requests are waiting, by email and Discord, as configured.
 * Called when a request confirms and on the maintenance tick, which sends what the hourly bound
 * held back. The claim is one statement: it moves `last_sent_at` and marks the requests covered
 * only when something is fresh and the hour has passed, so two callers cannot both send. If every
 * channel fails the claim is undone, and the next tick tries again. Never throws; the requester's
 * confirmation has already succeeded and must not depend on a notice.
 */
export async function sendInviteAlert(
  pool: Pool,
  config: InviteRequestsConfig | undefined,
  siteUrl: string,
  warn: (message: string, error?: unknown) => void,
): Promise<void> {
  const notify = config?.notify;
  const email = config?.mailer && notify?.email;
  const webhook = notify?.discordWebhook;
  if (!email && !webhook) return;

  let claimed:
    { claimedAt: string; previous: string | null; waiting: number } | undefined;
  try {
    const { rows } = await pool.query<{
      claimedAt: string | null;
      previous: string | null;
      waiting: number;
    }>(
      `with prev as (select last_sent_at from invite_alert_state where id = true),
       fresh as (
         select count(*)::int as n from invite_requests
         where status = 'pending' and alerted_at is null
       ), gate as (
         update invite_alert_state set last_sent_at = now()
         where id = true and (select n from fresh) > 0
           and (last_sent_at is null or last_sent_at <= now() - interval '${ALERT_INTERVAL}')
         returning now() as at
       ), marked as (
         update invite_requests set alerted_at = (select at from gate)
         where status = 'pending' and alerted_at is null and exists (select 1 from gate)
         returning 1
       )
       select (select at from gate)::text as "claimedAt",
              (select last_sent_at from prev)::text as previous,
              (select count(*)::int from marked) as marked,
              (select count(*)::int from invite_requests where status = 'pending') as waiting`,
    );
    const row = rows[0];
    if (row?.claimedAt)
      claimed = {
        claimedAt: row.claimedAt,
        previous: row.previous,
        waiting: row.waiting,
      };
  } catch (error) {
    warn("invite alert claim failed", error);
    return;
  }
  if (!claimed) return;

  const link = new URL("/?admin", siteUrl);
  link.hash = "invite-requests";
  const message = alertText(claimed.waiting, link.toString());
  const attempts: Promise<void>[] = [];
  if (email && config?.mailer)
    attempts.push(
      config.mailer.send({
        to: email,
        subject: message.subject,
        text: message.text,
      }),
    );
  if (webhook) attempts.push(postDiscord(webhook, message.discord));
  const results = await Promise.allSettled(attempts);
  for (const result of results)
    if (result.status === "rejected")
      warn("invite alert delivery failed", result.reason);
  if (results.some((result) => result.status === "fulfilled")) return;

  // Nothing got through: give the claim back so the next tick tries again.
  try {
    await pool.query(
      `update invite_requests set alerted_at = null
       where alerted_at = $1::timestamptz and status = 'pending'`,
      [claimed.claimedAt],
    );
    await pool.query(
      `update invite_alert_state set last_sent_at = $2::timestamptz
       where id = true and last_sent_at = $1::timestamptz`,
      [claimed.claimedAt, claimed.previous],
    );
  } catch (error) {
    warn("invite alert release failed", error);
  }
}
