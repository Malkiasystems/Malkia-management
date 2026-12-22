-- Wholesale customer approval (Joe, 22 Dec 2026).
--
-- A wholesale customer added by anyone other than the super admin starts as
-- 'pending' and cannot be used until the super admin approves it:
--   * no voucher (invoice, cash sale, receipt, credit note...), journal line
--     or customer ledger entry can be written against it (database-enforced);
--   * the super admin is told on the MalkiaOS bell;
--   * only the super admin (users.is_super_admin) can approve or reject.
-- Cash/retail customers are never held. Every existing customer is approved.
-- Writes with no signed-in user (service role, SQL editor) are not held.

alter table public.customers
  add column if not exists approval_status text not null default 'approved'
    check (approval_status in ('pending', 'approved', 'rejected')),
  add column if not exists approval_requested_by uuid,
  add column if not exists approval_requested_at timestamptz,
  add column if not exists approval_decided_by uuid,
  add column if not exists approval_decided_at timestamptz,
  add column if not exists approval_note text;

create index if not exists customers_pending_approval_idx
  on public.customers (approval_requested_at) where approval_status = 'pending';

-- public.users id of the signed-in person. Legacy accounts have a users.id
-- that differs from auth.uid(), so match on email as well (see os_me()).
create or replace function public.customer_actor_id()
returns uuid language sql stable security definer set search_path to 'public' as $$
  select u.id from public.users u
  where u.is_active
    and (u.id = auth.uid() or lower(u.email) = lower(nullif(auth.jwt() ->> 'email', '')))
  order by (u.id = auth.uid()) desc
  limit 1
$$;

-- True when the signed-in person may approve wholesale customers.
create or replace function public.is_customer_approver()
returns boolean language sql stable security definer set search_path to 'public' as $$
  select coalesce((
    select u.is_super_admin from public.users u where u.id = public.customer_actor_id()
  ), false)
$$;

create or replace function public.customers_approval_gate()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare
  v_signed_in boolean := auth.uid() is not null;
  v_approver boolean := false;
begin
  if v_signed_in then v_approver := public.is_customer_approver(); end if;

  if tg_op = 'INSERT' then
    if coalesce(new.customer_type, 'cash') = 'cash' or not v_signed_in then
      new.approval_status := 'approved';
    elsif v_approver then
      new.approval_status := 'approved';
      new.approval_decided_by := public.customer_actor_id();
      new.approval_decided_at := now();
    else
      new.approval_status := 'pending';
      new.approval_requested_by := public.customer_actor_id();
      new.approval_requested_at := now();
      new.approval_decided_by := null;
      new.approval_decided_at := null;
    end if;
    return new;
  end if;

  -- UPDATE
  if not v_signed_in or v_approver then
    if new.approval_status is distinct from old.approval_status and v_approver then
      new.approval_decided_by := public.customer_actor_id();
      new.approval_decided_at := now();
    end if;
    return new;
  end if;

  -- Everyone else: turning a retail contact into a wholesale customer needs
  -- approval just like adding one.
  if coalesce(old.customer_type, 'cash') = 'cash' and coalesce(new.customer_type, 'cash') <> 'cash' then
    new.approval_status := 'pending';
    new.approval_requested_by := public.customer_actor_id();
    new.approval_requested_at := now();
    new.approval_decided_by := null;
    new.approval_decided_at := null;
    new.approval_note := null;
    return new;
  end if;

  if new.approval_status is distinct from old.approval_status then
    raise exception 'Only the super admin can approve or reject a wholesale customer.'
      using errcode = 'insufficient_privilege';
  end if;
  -- The record of who asked and who decided is not editable.
  new.approval_requested_by := old.approval_requested_by;
  new.approval_requested_at := old.approval_requested_at;
  new.approval_decided_by := old.approval_decided_by;
  new.approval_decided_at := old.approval_decided_at;
  new.approval_note := old.approval_note;
  return new;
end $$;

drop trigger if exists trg_customers_approval_gate on public.customers;
create trigger trg_customers_approval_gate
  before insert or update on public.customers
  for each row execute function public.customers_approval_gate();

-- The decision itself. Rejecting also retires the record (is_active = false)
-- so it leaves every list; the reason is kept on the row.
create or replace function public.decide_customer_approval(p_customer uuid, p_approve boolean, p_note text default null)
returns text language plpgsql security definer set search_path to 'public' as $$
declare v_status text; v_name text;
begin
  if not public.is_customer_approver() then
    raise exception 'Only the super admin can approve or reject a wholesale customer.'
      using errcode = 'insufficient_privilege';
  end if;
  select c.approval_status, coalesce(nullif(btrim(c.company), ''), c.name)
    into v_status, v_name from public.customers c where c.id = p_customer for update;
  if not found then raise exception 'Customer not found.'; end if;
  if v_status <> 'pending' then
    raise exception '% is not waiting for approval (current status: %).', v_name, v_status;
  end if;
  if not p_approve and nullif(btrim(coalesce(p_note, '')), '') is null then
    raise exception 'Give a reason for rejecting %.', v_name;
  end if;
  update public.customers
     set approval_status = case when p_approve then 'approved' else 'rejected' end,
         approval_note = nullif(btrim(coalesce(p_note, '')), ''),
         is_active = case when p_approve then is_active else false end
   where id = p_customer;
  return case when p_approve then 'approved' else 'rejected' end;
end $$;

revoke all on function public.decide_customer_approval(uuid, boolean, text) from public, anon;
grant execute on function public.decide_customer_approval(uuid, boolean, text) to authenticated;
revoke all on function public.is_customer_approver() from public, anon;
grant execute on function public.is_customer_approver() to authenticated;
revoke all on function public.customer_actor_id() from public, anon;
grant execute on function public.customer_actor_id() to authenticated;

-- Nothing may be booked against a customer who is not approved. Guarded on
-- journal lines, vouchers and the customer ledger, so whichever a posting
-- writes first refuses before anything is saved.
create or replace function public.assert_customer_approved()
returns trigger language plpgsql security definer set search_path to 'public' as $$
declare v_status text; v_name text;
begin
  if new.customer_id is null then return new; end if;
  if tg_op = 'UPDATE' and new.customer_id is not distinct from old.customer_id then return new; end if;
  select c.approval_status, coalesce(nullif(btrim(c.company), ''), c.name)
    into v_status, v_name from public.customers c where c.id = new.customer_id;
  if v_status = 'pending' then
    raise exception '% is waiting for approval and cannot be used yet. Ask the super admin to approve this customer on the Customers page.', v_name
      using errcode = 'P0001';
  elsif v_status = 'rejected' then
    raise exception '% was not approved as a wholesale customer and cannot be used.', v_name
      using errcode = 'P0001';
  end if;
  return new;
end $$;

drop trigger if exists trg_customer_approved_vouchers on public.vouchers;
create trigger trg_customer_approved_vouchers
  before insert or update of customer_id on public.vouchers
  for each row execute function public.assert_customer_approved();

drop trigger if exists trg_customer_approved_journal_lines on public.journal_lines;
create trigger trg_customer_approved_journal_lines
  before insert or update of customer_id on public.journal_lines
  for each row execute function public.assert_customer_approved();

drop trigger if exists trg_customer_approved_ledger on public.customer_ledger_entries;
create trigger trg_customer_approved_ledger
  before insert or update of customer_id on public.customer_ledger_entries
  for each row execute function public.assert_customer_approved();

-- Bell: tell the super admin a wholesale customer is waiting.
CREATE OR REPLACE FUNCTION public.os_notifications()
 RETURNS TABLE(key text, kind text, urgent boolean, title text, detail text, page text, url text, since timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
#variable_conflict use_column
declare
  v_id uuid; v_perms text[]; v_super boolean; v_hours numeric; v_approver boolean;
begin
  select m.id, m.permissions into v_id, v_perms from public.os_me() m;
  if v_id is null then
    raise exception 'Sign in to MalkiaOS as staff to see notifications.' using errcode = '42501';
  end if;
  v_super := cardinality(v_perms) >= 40;
  -- Wholesale customer approvals go to the named super admin only (users.is_super_admin),
  -- not to everyone holding 40+ permissions.
  v_approver := exists (select 1 from public.users u where u.id = v_id and u.is_active and u.is_super_admin);

  if exists (select 1 from public.os_notification_mutes x where x.user_id = v_id and x.key = 'all') then
    return;
  end if;

  begin
    v_hours := (select s.value::numeric from public.circle_msg_settings s where s.key = 'escalate_hours');
  exception when others then v_hours := null;
  end;
  v_hours := coalesce(v_hours, 6);

  return query
  with items as (
    select ('circle_question:' || q.id)::text as key, 'circle_question'::text as kind,
           (q.created_at <= now() - make_interval(secs => (v_hours * 3600)::double precision)) as urgent,
           'Circle question waiting for a midwife'::text as title,
           left(coalesce(nullif(btrim(q.title), ''), q.body, ''), 140)::text as detail,
           'circle-messages'::text as page,
           ('https://www.malkia.co.tz/circle/swali/' || q.id)::text as url,
           q.created_at as since
    from public.circle_questions q
    where (v_super or 'crm.konnect' = any(v_perms))
      and q.deleted_at is null
      and not exists (select 1 from public.circle_answers a
                      where a.question_id = q.id and a.is_expert and a.deleted_at is null)

    union all
    select ('expert_application:' || p.user_id)::text, 'expert_application'::text, true,
           'Circle expert application waiting'::text,
           (coalesce(p.name, 'Someone') || coalesce(' · ' || nullif(p.expert_profession, ''), '')
             || coalesce(' · ' || nullif(p.expert_workplace, ''), ''))::text,
           null::text, 'https://www.malkia.co.tz/admin'::text,
           coalesce(p.expert_applied_at, p.created_at)
    from public.circle_profiles p
    where (v_super or 'crm.konnect' = any(v_perms))
      and p.expert_status = 'pending' and not coalesce(p.is_test, false)

    union all
    select ('review_reported:' || r.id)::text, 'review'::text, false,
           'Hospital review reported by mothers'::text,
           left(coalesce(r.comment, ''), 140)::text,
           'circle-moderation'::text, null::text,
           (select max(rr.created_at) from public.registry_review_reports rr where rr.review_id = r.id)
    from public.registry_reviews r
    where (v_super or 'crm.view' = any(v_perms) or 'crm.konnect' = any(v_perms))
      and r.status = 'approved'
      and exists (select 1 from public.registry_review_reports rr where rr.review_id = r.id)

    union all
    select ('review_held:' || r.id)::text, 'review'::text, false,
           'Hospital review held for checking'::text,
           left(coalesce(r.comment, ''), 140)::text,
           'circle-moderation'::text, null::text, r.created_at
    from public.registry_reviews r
    where (v_super or 'crm.view' = any(v_perms) or 'crm.konnect' = any(v_perms))
      and r.status = 'pending'

    union all
    select ('approval:' || a.id)::text, 'approval'::text,
           (a.requested_at <= now() - interval '24 hours'),
           'Approval waiting for your decision'::text,
           left(coalesce(a.reference_number, '') || coalesce(' · ' || nullif(a.request_summary, ''), ''), 140)::text,
           'approvals'::text, null::text, a.requested_at
    from public.approval_requests a
    where a.assigned_to = v_id and a.status = 'pending'

    union all
    select ('payment_hold:' || h.id)::text, 'payment_hold'::text, false,
           'Payment waiting for approval'::text,
           left(coalesce(h.ref, '') || coalesce(' · ' || nullif(h.customer_name, ''), '')
             || coalesce(' · TZS ' || to_char(h.amount, 'FM999,999,999,990'), ''), 140)::text,
           'payment-approvals'::text, null::text, h.created_at
    from public.invoice_payment_holds h
    where (v_super or 'sales.approve_advance' = any(v_perms))
      and h.status = 'pending'

    union all
    select ('customer_approval:' || c.id)::text, 'customer_approval'::text,
           (coalesce(c.approval_requested_at, c.created_at) <= now() - interval '24 hours'),
           'Wholesale customer waiting for your approval'::text,
           left(coalesce(nullif(btrim(c.company), ''), c.name, 'New customer')
             || coalesce(' · ' || nullif(c.customer_number, ''), '')
             || coalesce(' · added by ' || (select u.full_name from public.users u where u.id = c.approval_requested_by), ''), 140)::text,
           'customers'::text, null::text, coalesce(c.approval_requested_at, c.created_at)
    from public.customers c
    where v_approver and c.approval_status = 'pending' and c.is_active
  )
  select i.key, i.kind, i.urgent, i.title, i.detail, i.page, i.url, i.since
  from items i
  where not exists (select 1 from public.os_notification_mutes x
                    where x.user_id = v_id and x.key in ('item:' || i.key, 'kind:' || i.kind))
  order by i.urgent desc, i.since asc nulls last
  limit 100;
end $function$;
