-- One confirmed click can be accepted only once, including concurrent retries.
create table public.wa_customer_document_requests (
  id uuid primary key,
  actor_id uuid not null,
  customer_id uuid not null,
  document_key text not null,
  accepted boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.wa_customer_document_requests enable row level security;
revoke all on public.wa_customer_document_requests from public, anon, authenticated;
grant select, insert, update on public.wa_customer_document_requests to service_role;
