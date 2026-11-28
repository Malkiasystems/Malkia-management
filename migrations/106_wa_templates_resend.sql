-- The business WhatsApp number moved to a new Meta account on 28 Nov 2026.
-- Templates are approved per Meta account, so every template approved on the
-- old account has to be sent to Meta again. These columns record that.
--   resubmitted_at  when the template was last sent again to Meta
--   previous_sid    the provider id it had before that (kept for the record)
--   meta_name       the name Meta knows it by, when it differs from ours
alter table public.wa_templates
  add column if not exists resubmitted_at timestamptz,
  add column if not exists previous_sid text,
  add column if not exists meta_name text;

-- When the number changed Meta account. A template created before this moment
-- and not sent again since is not usable on the number.
insert into public.system_settings (key, value)
values ('wa_account_changed_at', '2026-11-28T14:00:00Z')
on conflict (key) do nothing;
