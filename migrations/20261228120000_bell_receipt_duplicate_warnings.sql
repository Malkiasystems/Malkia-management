-- Bell: tell the super admin when a receipt is posted after a duplicate
-- warning (Joe, 28 Dec 2026). Covers both kinds recorded in
-- ref_guard_overrides: a near-identical reference overridden with a reason,
-- and the new same-customer-same-amount warning. Shown for 14 days; each can
-- be dismissed from the bell like any other item.
-- Also on this date (data, not schema): the near-identical-reference check
-- was switched on for 1030 CRDB Bank and 1022 NMB Bank (ref_guard_mode
-- 'off' -> 'lenient'); it had been off on those two accounts only.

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

    union all
    select ('receipt_warning:' || o.id)::text, 'receipt_warning'::text, false,
           'Receipt posted despite a duplicate warning'::text,
           left(coalesce(o.voucher_ref, 'Receipt') || ' looks like ' || coalesce(o.matched_voucher_ref, 'an earlier receipt')
             || coalesce(' · by ' || nullif(btrim(o.overridden_by), ''), '')
             || coalesce(' · ' || nullif(o.reason, ''), ''), 140)::text,
           'vouchers'::text, null::text, o.created_at
    from public.ref_guard_overrides o
    where v_approver and o.created_at >= now() - interval '14 days'
  )
  select i.key, i.kind, i.urgent, i.title, i.detail, i.page, i.url, i.since
  from items i
  where not exists (select 1 from public.os_notification_mutes x
                    where x.user_id = v_id and x.key in ('item:' || i.key, 'kind:' || i.kind))
  order by i.urgent desc, i.since asc nulls last
  limit 100;
end $function$;
