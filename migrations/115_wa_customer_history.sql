begin;

create schema if not exists wa_customer_history_internal;
revoke all on schema wa_customer_history_internal from public, anon, authenticated;
grant usage on schema wa_customer_history_internal to authenticated;

create or replace function wa_customer_history_internal.wa_customer_contact_choices(p_customer_id uuid)
returns table (phone text, match_kind text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  can_view_staff boolean;
begin
  perform public.wa_inbox_assert();
  can_view_staff := public.wa_staff_chats_allowed();

  if exists (select 1 from public.wa_contacts c where c.os_customer_id = p_customer_id) then
    return query
      select c.phone, 'linked'::text
      from public.wa_contacts c
      where c.os_customer_id = p_customer_id
        and (can_view_staff or not public.wa_is_staff_phone(c.phone))
      order by c.last_message_at desc nulls last, c.phone;
    return;
  end if;

  -- Offer a match without attaching the conversation. A shared number or
  -- a contact assigned to a different customer is never a suggestion.
  return query
    with possible as (
      select c.phone
      from public.customers customer
      join public.wa_contacts c
        on c.phone in (public.tz_e164(customer.whatsapp), public.tz_e164(customer.phone))
      where customer.id = p_customer_id
        and c.os_customer_id is null
        and (can_view_staff or not public.wa_is_staff_phone(c.phone))
        and not exists (
          select 1 from public.customers other
          where other.id <> customer.id
            and c.phone in (public.tz_e164(other.whatsapp), public.tz_e164(other.phone))
        )
    )
    select p.phone, 'suggested'::text from possible p
    where (select count(*) from possible) = 1;
end;
$$;

revoke all on function wa_customer_history_internal.wa_customer_contact_choices(uuid) from public, anon, authenticated;
grant execute on function wa_customer_history_internal.wa_customer_contact_choices(uuid) to authenticated;

create or replace function public.wa_customer_contact_choices(p_customer_id uuid)
returns table (phone text, match_kind text)
language sql
security invoker
set search_path = ''
as $$
  select * from wa_customer_history_internal.wa_customer_contact_choices(p_customer_id)
$$;

revoke all on function public.wa_customer_contact_choices(uuid) from public, anon, authenticated;
grant execute on function public.wa_customer_contact_choices(uuid) to authenticated;

commit;
