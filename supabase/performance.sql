-- Optional. Indexes for when the clinic has many thousands of cases; with
-- fewer, the database is already as fast without them. Safe to run more than
-- once, in the Supabase SQL editor. It changes no data.

-- Repeat patients and related cases are looked up by mobile.
create index if not exists cases_mobile_idx on cases (mobile);

-- The cases page reads open and closed work separately, newest first.
create index if not exists cases_status_created_idx on cases (status, created_at desc);

-- Most cases never have a refund, so only those that do are indexed.
create index if not exists cases_refund_idx on cases (refund_status) where refund_status is not null;

-- Searching inside notes.
create extension if not exists pg_trgm with schema extensions;
create index if not exists case_events_message_idx
  on case_events using gin (message extensions.gin_trgm_ops);
