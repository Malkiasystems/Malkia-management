-- WhatsApp broadcasts: one approved template sent to many customers.
-- (CRM > Broadcast, 11 Dec 2026, Joe: "i dont see option to send template
-- messages to all customers or selected customers ... build it pls".)
--
-- wa_broadcasts            one row per send: which template, the shared
--                          wording for its blanks, who started it.
-- wa_broadcast_recipients  one row per person in that send, with what
--                          happened to them (sent, skipped and why, failed).
--
-- Both tables are written and read only by the wa-broadcast edge function
-- (service role). Row level security is on with no policies, so the app
-- cannot read customers' numbers from them directly.

create table if not exists public.wa_broadcasts (
  id              uuid primary key default gen_random_uuid(),
  title           text not null,
  template_id     uuid not null references public.wa_templates(id),
  template_name   text not null,
  template_sid    text not null,
  category        text not null,
  audience        text not null,
  variables       jsonb not null default '{}'::jsonb,
  name_blank      text,
  media_path      text,
  media_kind      text,
  status          text not null default 'sending' check (status in ('sending', 'done', 'stopped')),
  total           integer not null default 0,
  created_by      uuid,
  created_by_name text,
  created_at      timestamptz not null default now(),
  finished_at     timestamptz
);

create table if not exists public.wa_broadcast_recipients (
  id            uuid primary key default gen_random_uuid(),
  broadcast_id  uuid not null references public.wa_broadcasts(id) on delete cascade,
  phone         text not null,
  name          text,
  customer_id   uuid,
  status        text not null default 'queued' check (status in ('queued', 'sent', 'skipped', 'failed')),
  reason        text,
  wa_message_id uuid,
  done_at       timestamptz,
  unique (broadcast_id, phone)
);
create index if not exists wa_broadcast_recipients_queue on public.wa_broadcast_recipients (broadcast_id, status);

alter table public.wa_broadcasts enable row level security;
alter table public.wa_broadcast_recipients enable row level security;
revoke all on public.wa_broadcasts from anon, authenticated;
revoke all on public.wa_broadcast_recipients from anon, authenticated;
