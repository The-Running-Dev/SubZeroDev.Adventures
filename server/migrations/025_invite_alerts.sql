-- Admin alerts for confirmed invite requests (decided 2026-12-20): a notice goes to the owner
-- when requests wait, at most one an hour. `alerted_at` marks a request a notice already covered;
-- `invite_alert_state` holds when the last notice went out, so the hourly bound survives restarts.
--
-- Additive only: a nullable column and a new table. The previous release never reads either.

alter table invite_requests add column alerted_at timestamptz;

create table invite_alert_state (
  id boolean primary key default true check (id),
  last_sent_at timestamptz
);
insert into invite_alert_state (id) values (true);
