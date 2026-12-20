-- One-click invite approval (decided 2026-12-20): Approve asks Platform's invitation service to
-- create the member and email the setup link, so the queue no longer records anything by hand.
-- `inviting` is a request Approve has claimed and Platform has not yet confirmed; `invited` is one
-- whose setup email Platform reports accepted (or whose member has enrolled). The Platform
-- operation id keeps living in platform_operation_id. Decline keeps writing `closed`.
--
-- contract: widens invite_requests' status check and its open-email index to the two new states.
-- The previous release never writes either state, and its actions only match `pending` and
-- `reviewing`, so it leaves a row in either state alone; its queue lists the status as returned.
-- Rows already in `reviewing` or `mail_accepted` stay valid and keep their meaning.

alter table invite_requests drop constraint invite_requests_status_check;
alter table invite_requests add constraint invite_requests_status_check
  check (status in ('unconfirmed', 'pending', 'reviewing', 'mail_accepted', 'closed', 'inviting', 'invited'));

drop index invite_requests_open_email;
create unique index invite_requests_open_email
  on invite_requests (email) where status in ('unconfirmed', 'pending', 'reviewing', 'inviting');

-- What Platform last answered: its state, the username it chose, and the reason when it needs
-- the owner. Only for display; Platform's own record is the truth.
alter table invite_requests
  add column platform_state text,
  add column platform_username text,
  add column platform_detail text;
