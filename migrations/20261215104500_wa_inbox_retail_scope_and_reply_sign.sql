-- WhatsApp inbox: a retail-only permission, and the sender's name on replies.
-- Applied to the live database on 15 Dec 2026, BEFORE the code that uses it.
--
-- crm.inbox.retail gives the inbox limited to retail customers and unknown
-- numbers: no wholesale, no staff or salary slip chats, no Circle-only mothers.
-- The limit lives in one function, wa_phone_in_scope(), applied to every inbox
-- read, every inbox write and both row rules, so it holds for lists, search,
-- the waiting count, live updates and direct table reads alike. Users with the
-- full crm.inbox permission (or 40+ permissions) are unaffected: for them
-- wa_phone_in_scope() is always true.
--
-- wa_messages.sent_by / sent_by_name record who typed a reply in MalkiaOS.
-- wa_inbox_sign_reply() takes the name from the login, never from the screen.
--
-- Existing functions are patched by exact text replacement so the rest of each
-- stays byte for byte what was live; the block refuses to run on an unexpected
-- shape and skips anything already patched.

alter table public.wa_messages add column if not exists sent_by uuid;
alter table public.wa_messages add column if not exists sent_by_name text;

create or replace function public.wa_inbox_retail_only()
returns boolean language sql stable security definer set search_path to 'public' as $f$
  select exists (
    select 1 from users u
    where u.is_active
      and (u.id = auth.uid() or exists (select 1 from auth.users a where a.id = auth.uid() and lower(a.email) = lower(u.email)))
      and 'crm.inbox.retail' = any(u.permissions)
      and not (coalesce(array_length(u.permissions, 1), 0) >= 40 or 'crm.inbox' = any(u.permissions))
  )
$f$;

create or replace function public.wa_phone_in_scope(p_phone text)
returns boolean language sql stable security definer set search_path to 'public' as $f$
  select case when not wa_inbox_retail_only() then true
    else not wa_is_staff_phone(p_phone) and coalesce((
      select not ((cu.customer_type = 'wholesale') is true or (cu.id is null and c.dealer_shop_id is not null))
         and not (cu.id is null and wa_is_circle_mother(c.phone, c.circle_user_id))
      from wa_contacts c left join customers cu on cu.id = c.os_customer_id
      where c.phone = p_phone), true)
  end
$f$;
revoke all on function public.wa_inbox_retail_only() from public, anon;
revoke all on function public.wa_phone_in_scope(text) from public, anon;
grant execute on function public.wa_inbox_retail_only() to authenticated;
grant execute on function public.wa_phone_in_scope(text) to authenticated;

do $mig$
declare
  r record; d text; n int;
  patches jsonb := jsonb_build_array(
    jsonb_build_array('wa_inbox_allowed()', $a$'crm.inbox' = any(u.permissions)$a$, $b$('crm.inbox' = any(u.permissions) or 'crm.inbox.retail' = any(u.permissions))$b$),
    jsonb_build_array('wa_inbox_assert()', $a$'crm.inbox' = any(u.permissions)$a$, $b$('crm.inbox' = any(u.permissions) or 'crm.inbox.retail' = any(u.permissions))$b$),
    jsonb_build_array('wa_contacts_list(text,integer)', $a$(v_staff_ok or not wa_is_staff_phone(c.phone))$a$, $b$(v_staff_ok or not wa_is_staff_phone(c.phone)) and wa_phone_in_scope(c.phone)$b$),
    jsonb_build_array('wa_contacts_by_kind(text,text,integer)', $a$(v_staff_ok or not wa_is_staff_phone(c.phone))$a$, $b$(v_staff_ok or not wa_is_staff_phone(c.phone)) and wa_phone_in_scope(c.phone)$b$),
    jsonb_build_array('wa_inbox_waiting()', $a$(v_staff_ok or not wa_is_staff_phone(c.phone))$a$, $b$(v_staff_ok or not wa_is_staff_phone(c.phone)) and wa_phone_in_scope(c.phone)$b$),
    jsonb_build_array('wa_contact_kinds()', $a$where v_staff_ok or not wa_is_staff_phone(c.phone);$a$, $b$where (v_staff_ok or not wa_is_staff_phone(c.phone)) and wa_phone_in_scope(c.phone);$b$),
    jsonb_build_array('wa_messages_list(text,integer)', $a$(v_staff_ok or not wa_message_is_private(w.phone, w.direction, w.purpose))$a$, $b$(v_staff_ok or not wa_message_is_private(w.phone, w.direction, w.purpose)) and wa_phone_in_scope(w.phone)$b$),
    jsonb_build_array('wa_messages_list(text,integer)', $a$case when w.purpose = 'payslip' then null else w.media_status end$a$, $b$case when w.purpose = 'payslip' then null else w.media_status end, w.sent_by, w.sent_by_name$b$),
    jsonb_build_array('wa_inbox_threads(text[],integer)', $a$(v_staff_ok or not wa_message_is_private(w.phone, w.direction, w.purpose))$a$, $b$(v_staff_ok or not wa_message_is_private(w.phone, w.direction, w.purpose)) and wa_phone_in_scope(w.phone)$b$),
    jsonb_build_array('wa_inbox_threads(text[],integer)', $a$case when m.purpose = 'payslip' then null else m.media_status end$a$, $b$case when m.purpose = 'payslip' then null else m.media_status end, m.sent_by, m.sent_by_name$b$),
    jsonb_build_array('wa_inbox_search(text,integer,boolean)', $a$(v_staff_ok or not wa_message_is_private(m.phone, m.direction, m.purpose))$a$, $b$(v_staff_ok or not wa_message_is_private(m.phone, m.direction, m.purpose)) and wa_phone_in_scope(m.phone)$b$),
    jsonb_build_array('wa_inbox_mark_handled(text)', $a$where phone = p_phone;$a$, $b$where phone = p_phone and wa_phone_in_scope(phone);$b$),
    jsonb_build_array('wa_inbox_mark_handled_bulk(text)', $a$coalesce(reply_priority,'normal') = p_priority;$a$, $b$coalesce(reply_priority,'normal') = p_priority and wa_phone_in_scope(phone);$b$),
    jsonb_build_array('wa_inbox_set_priority(text,text)', $a$where phone = p_phone and needs_reply_since is not null;$a$, $b$where phone = p_phone and wa_phone_in_scope(phone) and needs_reply_since is not null;$b$),
    jsonb_build_array('wa_contact_set_consent(text,boolean)', $a$where phone = p_phone;$a$, $b$where phone = p_phone and wa_phone_in_scope(phone);$b$),
    jsonb_build_array('wa_contact_set_tags(text,text[])', $a$where phone = p_phone;$a$, $b$where phone = p_phone and wa_phone_in_scope(phone);$b$)
  );
begin
  for r in select p->>0 sig, p->>1 a, p->>2 b from jsonb_array_elements(patches) p loop
    d := pg_get_functiondef(('public.' || r.sig)::regprocedure);
    if position(r.b in d) > 0 then continue; end if;
    n := (length(d) - length(replace(d, r.a, ''))) / length(r.a);
    if n <> 1 then raise exception 'Unexpected shape in % (% matches for: %). Nothing changed.', r.sig, n, r.a; end if;
    execute replace(d, r.a, r.b);
  end loop;
end $mig$;

alter policy wa_contacts_inbox_read on public.wa_contacts using (
  (select wa_inbox_allowed())
  and ((not wa_is_staff_phone(phone)) or (select wa_staff_chats_allowed()))
  and wa_phone_in_scope(phone)
);
alter policy wa_messages_staff_read on public.wa_messages using (
  (select wa_is_staff()) and
  case
    when wa_message_is_private(phone, direction, purpose) then (select wa_staff_chats_allowed())
    when (select wa_inbox_retail_only()) then wa_phone_in_scope(phone)
    else ((direction = 'out') or (select wa_inbox_allowed()))
  end
);

create or replace function public.wa_inbox_sign_reply(p_phone text, p_twilio_sid text default null)
returns text language plpgsql security definer set search_path to 'public' as $f$
declare v_uid uuid; v_name text; v_id uuid;
begin
  v_uid := wa_inbox_assert();
  if not wa_phone_in_scope(p_phone) then return null; end if;
  select full_name into v_name from users where id = v_uid;
  select m.id into v_id from wa_messages m
   where m.phone = p_phone and m.direction = 'out' and m.sent_by is null
     and m.created_at > now() - interval '5 minutes'
     and coalesce(m.purpose, '') not in ('receipt', 'invoice', 'order', 'payslip', 'otp')
     and (p_twilio_sid is null or m.twilio_sid = p_twilio_sid)
   order by m.created_at desc limit 1;
  if v_id is null then return null; end if;
  update wa_messages set sent_by = v_uid, sent_by_name = v_name where id = v_id;
  return v_name;
end $f$;
revoke all on function public.wa_inbox_sign_reply(text, text) from public, anon;
grant execute on function public.wa_inbox_sign_reply(text, text) to authenticated;
