create table invite_requests (
  id integer generated always as identity primary key,
  email text not null,
  status text not null default 'pending'
    check (status in ('pending', 'reviewing', 'mail_accepted', 'closed')),
  platform_operation_id text unique
    check (platform_operation_id ~ '^r-[a-f0-9]{24}$'),
  revision integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (status <> 'mail_accepted' or platform_operation_id is not null)
);

create unique index invite_requests_open_email
  on invite_requests (email) where status in ('pending', 'reviewing');

create index invite_requests_updated_at on invite_requests (updated_at);

create table invite_request_intake (
  window_start timestamptz not null,
  bucket text not null,
  count integer not null check (count > 0),
  primary key (window_start, bucket)
);
