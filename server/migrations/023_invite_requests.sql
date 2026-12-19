create table invite_requests (
  id integer generated always as identity primary key,
  email text not null,
  status text not null default 'unconfirmed'
    check (status in ('unconfirmed', 'pending', 'reviewing', 'mail_accepted', 'closed')),
  -- SHA-256 of the confirmation link's token. Kept after confirmation so a second click on
  -- the same link still answers that the request is confirmed.
  confirm_token_hash text unique,
  confirm_expires_at timestamptz,
  platform_operation_id text unique
    check (platform_operation_id ~ '^r-[a-f0-9]{24}$'),
  revision integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status <> 'unconfirmed'
    or (confirm_token_hash is not null and confirm_expires_at is not null)),
  check (status <> 'mail_accepted' or platform_operation_id is not null)
);

create unique index invite_requests_open_email
  on invite_requests (email) where status in ('unconfirmed', 'pending', 'reviewing');

create index invite_requests_updated_at on invite_requests (updated_at);

create table invite_request_intake (
  window_start timestamptz not null,
  bucket text not null,
  count integer not null check (count > 0),
  primary key (window_start, bucket)
);
