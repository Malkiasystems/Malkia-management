-- Keep employee self-service, recruitment and company HR on separate policies.
create function hrm_private.self_employee_ids()
returns setof uuid language sql stable security invoker set search_path = '' as $$
  select e.id from public.hrm_employees e
  where e.is_active and lower(e.email) = lower((select auth.jwt()->>'email'))
$$;
revoke all on function hrm_private.self_employee_ids() from public, anon;
grant execute on function hrm_private.self_employee_ids() to authenticated;

do $policies$
declare
  relation text;
  company_access text;
begin
  foreach relation in array array[
    'hrm_applicants', 'hrm_job_openings', 'hrm_appraisals', 'hrm_assets',
    'hrm_attendance', 'hrm_attendance_punches', 'hrm_devices', 'hrm_events',
    'hrm_kpi_assignment_lines', 'hrm_kpi_assignments', 'hrm_kpi_gates',
    'hrm_kpi_kpis', 'hrm_kpi_kras', 'hrm_kpi_templates',
    'hrm_leave_balances', 'hrm_leave_requests', 'hrm_letters'
  ] loop
    company_access := case when relation in ('hrm_applicants', 'hrm_job_openings')
      then 'hrm_private.allowed(array[''hrm.confidential'', ''hrm.recruit''])'
      else 'hrm_private.allowed(array[''hrm.confidential''])'
    end;
    execute format('alter table public.%I enable row level security', relation);
    execute format('drop policy if exists %I on public.%I', relation || '_staff_full', relation);
    execute format('revoke all on public.%I from public, anon', relation);
    execute format('revoke truncate, references, trigger on public.%I from authenticated', relation);
    execute format(
      'create policy hr_company on public.%I for all to authenticated using ((select %s)) with check ((select %s))',
      relation, company_access, company_access
    );
  end loop;

  foreach relation in array array[
    'hrm_appraisals', 'hrm_assets', 'hrm_attendance', 'hrm_kpi_assignments',
    'hrm_leave_balances', 'hrm_leave_requests', 'hrm_letters'
  ] loop
    execute format(
      'create policy hr_self_read on public.%I for select to authenticated
       using (employee_id in (select hrm_private.self_employee_ids()))', relation
    );
  end loop;
end
$policies$;

create policy hr_self_read on public.hrm_events for select to authenticated
  using (exists (select 1 from hrm_private.self_employee_ids()));

create policy hr_self_request on public.hrm_leave_requests for insert to authenticated
  with check (employee_id in (select hrm_private.self_employee_ids())
    and status = 'pending' and approved_by is null and approved_at is null
    and end_date >= start_date and days = end_date - start_date + 1);

create policy hr_self_clock_in on public.hrm_attendance for insert to authenticated
  with check (employee_id in (select hrm_private.self_employee_ids())
    and date = (now() at time zone 'Africa/Dar_es_Salaam')::date
    and entry_type in ('office', 'field', 'remote') and status in ('present', 'late')
    and clock_in is not null and clock_out is null and hours is null and notes is null);
create policy hr_self_clock_out on public.hrm_attendance for update to authenticated
  using (employee_id in (select hrm_private.self_employee_ids())
    and date = (now() at time zone 'Africa/Dar_es_Salaam')::date
    and clock_in is not null and clock_out is null)
  with check (employee_id in (select hrm_private.self_employee_ids())
    and date = (now() at time zone 'Africa/Dar_es_Salaam')::date
    and clock_out is not null and hours between 0 and 24);

create policy hr_self_read on public.hrm_kpi_assignment_lines for select to authenticated
  using (assignment_id in (
    select id from public.hrm_kpi_assignments
    where employee_id in (select hrm_private.self_employee_ids())
  ));
create policy hr_self_edit on public.hrm_kpi_assignments for update to authenticated
  using (employee_id in (select hrm_private.self_employee_ids()) and status in ('draft', 'rejected'))
  with check (employee_id in (select hrm_private.self_employee_ids())
    and status in ('draft', 'rejected', 'self_rated'));
create policy hr_self_edit on public.hrm_kpi_assignment_lines for update to authenticated
  using (assignment_id in (
    select id from public.hrm_kpi_assignments
    where employee_id in (select hrm_private.self_employee_ids()) and status in ('draft', 'rejected')
  ))
  with check (assignment_id in (
    select id from public.hrm_kpi_assignments
    where employee_id in (select hrm_private.self_employee_ids()) and status in ('draft', 'rejected')
  ));

-- Row policies enforce ownership. Keep manager-only fields immutable on self updates.
create function hrm_private.guard_self_edit()
returns trigger language plpgsql security invoker set search_path = '' as $$
declare
  self_fields text[];
begin
  if current_user <> 'authenticated' or hrm_private.allowed(array['hrm.confidential']) then
    return new;
  end if;
  self_fields := case tg_table_name
    when 'hrm_attendance' then array['clock_out', 'hours']
    when 'hrm_kpi_assignment_lines' then array['self_actual']
    else array['status', 'employee_notes', 'self_submitted_at']
  end;
  if (to_jsonb(new) - self_fields) is distinct from (to_jsonb(old) - self_fields) then
    raise insufficient_privilege using message = 'Only employee self-service fields can be updated';
  end if;
  if tg_table_name = 'hrm_kpi_assignments' then
    if new.status is distinct from old.status and new.status is distinct from 'self_rated' then
      raise insufficient_privilege using message = 'Employees can only submit their own scorecard for review';
    end if;
    if new.status is distinct from old.status then
      new.self_submitted_at := now();
    else
      new.self_submitted_at := old.self_submitted_at;
    end if;
  end if;
  return new;
end $$;
revoke all on function hrm_private.guard_self_edit() from public, anon, authenticated;

create trigger hr_attendance_self_fields before update on public.hrm_attendance
  for each row execute function hrm_private.guard_self_edit();
create trigger hr_kpi_assignment_self_fields before update on public.hrm_kpi_assignments
  for each row execute function hrm_private.guard_self_edit();
create trigger hr_kpi_line_self_fields before update on public.hrm_kpi_assignment_lines
  for each row execute function hrm_private.guard_self_edit();

-- Restrict raw salary-advance records, including the linked Finance rows.
create function hrm_private.is_salary_advance_journal(journal uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select auth.uid() is not null and exists (
    select 1 from public.journals j where j.id = journal
      and (j.journal_type = 'salary_advance' or j.source_type = 'salary_advance')
  )
$$;
revoke all on function hrm_private.is_salary_advance_journal(uuid) from public, anon;
grant execute on function hrm_private.is_salary_advance_journal(uuid) to authenticated;

create policy hr_advance_privacy on public.journals as restrictive for all to authenticated
  using ((journal_type is distinct from 'salary_advance' and source_type is distinct from 'salary_advance')
    or (select hrm_private.allowed(array['hrm.confidential'])))
  with check ((journal_type is distinct from 'salary_advance' and source_type is distinct from 'salary_advance')
    or (select hrm_private.allowed(array['hrm.confidential'])));
create policy hr_advance_privacy on public.journal_lines as restrictive for all to authenticated
  using (not hrm_private.is_salary_advance_journal(journal_id) or (select hrm_private.allowed(array['hrm.confidential'])))
  with check (not hrm_private.is_salary_advance_journal(journal_id) or (select hrm_private.allowed(array['hrm.confidential'])));
create policy hr_advance_privacy on public.vouchers as restrictive for all to authenticated
  using ((ref not like 'ADV-%' and not hrm_private.is_salary_advance_journal(journal_id))
    or (select hrm_private.allowed(array['hrm.confidential'])))
  with check ((ref not like 'ADV-%' and not hrm_private.is_salary_advance_journal(journal_id))
    or (select hrm_private.allowed(array['hrm.confidential'])));
create policy hr_advance_privacy on public.voucher_lines as restrictive for all to authenticated
  using (voucher_id is null or exists (select 1 from public.vouchers v where v.id = voucher_id))
  with check (voucher_id is null or exists (select 1 from public.vouchers v where v.id = voucher_id));

-- Finance bank statements retain the movement and omit identifying advance details.
create view public.posted_bank_statement_lines with (security_barrier = true) as
select l.id, l.account_id, l.created_at, l.debit, l.credit, j.posting_date,
  case when j.journal_type = 'salary_advance' or j.source_type = 'salary_advance'
            then 'Salary advance' else l.description end as description,
  case when j.journal_type = 'salary_advance' or j.source_type = 'salary_advance'
            then null else coalesce(j.source_ref, j.ref) end as voucher_ref,
  j.journal_type as voucher_type
from public.journal_lines l
join public.journals j on j.id = l.journal_id
join public.accounts a on a.id = l.account_id
where j.status = 'posted' and a.type = 'asset' and a.category = 'Cash & Bank'
  and ((select public.staff_can_post(array['accounting.view']))
    or (select hrm_private.allowed(array['hrm.confidential'])));
revoke all on public.posted_bank_statement_lines from public, anon, authenticated;
grant select on public.posted_bank_statement_lines to authenticated;

-- The consolidated report includes both journal legs without exposing voucher details.
alter function public.get_trial_balance(date) security definer;
alter function public.get_trial_balance(date) set search_path = public, pg_temp;
revoke execute on function public.get_trial_balance(date) from public, anon;
grant execute on function public.get_trial_balance(date) to authenticated, service_role;

create or replace function public.account_period_totals(p_from date, p_to date, p_account_ids uuid[] default null)
returns table(account_id uuid, debit numeric, credit numeric)
language sql stable security definer set search_path = '' as $$
  select l.account_id, coalesce(sum(l.debit), 0), coalesce(sum(l.credit), 0)
  from public.journal_lines l
  join public.journals j on j.id = l.journal_id
  where ((select auth.role()) = 'service_role' or (select public.is_staff()))
    and j.status = 'posted' and j.posting_date between p_from and p_to
    and (p_account_ids is null or l.account_id = any(p_account_ids))
    and ((j.journal_type is distinct from 'salary_advance' and j.source_type is distinct from 'salary_advance')
      or (select auth.role()) = 'service_role'
      or (select public.staff_can_post(array['accounting.view', 'reports.financials']))
      or (select hrm_private.allowed(array['hrm.confidential'])))
  group by l.account_id
$$;
revoke execute on function public.account_period_totals(date, date, uuid[]) from public, anon;
grant execute on function public.account_period_totals(date, date, uuid[]) to authenticated, service_role;

-- wa-send uses its request payload for delivery and stores only a log ID
-- before contacting the provider. Keep status and callback identifiers in the log.
create function hrm_private.has_payslip_reference(value text)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(value ~* '(^|[[:space:]]|/|%2f)payslips(/|%2f)', false)
$$;
revoke all on function hrm_private.has_payslip_reference(text) from public, anon, authenticated;

create function hrm_private.redact_wa_payslip()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.purpose = 'payslip' or hrm_private.has_payslip_reference(
    concat_ws(' ', new.body, new.error, new.media_url, new.media_path)
  ) then
    new.purpose := 'payslip';
    new.body := 'Salary slip sent';
    new.media_type := null;
    new.media_url := null;
    new.media_path := null;
    new.media_status := null;
    if hrm_private.has_payslip_reference(new.error) then
      new.error := 'WhatsApp provider rejected the payslip';
    end if;
  end if;
  return new;
end $$;
revoke all on function hrm_private.redact_wa_payslip() from public, anon, authenticated;
-- The WhatsApp sender and status callback use service_role.
grant usage on schema hrm_private to service_role;
grant execute on function hrm_private.has_payslip_reference(text) to service_role;

create trigger hr_redact_wa_payslip before insert or update on public.wa_messages
  for each row execute function hrm_private.redact_wa_payslip();

-- Remove previously logged URLs, including denormalized inbox previews.
update public.wa_messages set body = body
where purpose = 'payslip'
  or hrm_private.has_payslip_reference(concat_ws(' ', body, error, media_url, media_path));
update public.wa_contacts set
  last_message_body = case when hrm_private.has_payslip_reference(last_message_body)
    then 'Salary slip sent' else last_message_body end,
  last_inbound_body = case when hrm_private.has_payslip_reference(last_inbound_body)
    then 'Salary slip sent' else last_inbound_body end
where hrm_private.has_payslip_reference(last_message_body)
  or hrm_private.has_payslip_reference(last_inbound_body);

create policy hr_payslip_delivery_status on public.wa_messages for select to authenticated
  using (purpose = 'payslip' and (select hrm_private.allowed(array['hrm.confidential'])));

-- Keep the kiosk RPC signature for deployed clients and bind it to the login.
create policy hr_kiosk_settings on public.system_settings as restrictive for all to authenticated
  using (key is distinct from 'attendance_kiosk' or (select hrm_private.allowed(array['hrm.confidential'])))
  with check (key is distinct from 'attendance_kiosk' or (select hrm_private.allowed(array['hrm.confidential'])));

alter function public.attendance_kiosk_code() set schema hrm_private;
revoke execute on function hrm_private.attendance_kiosk_code() from public, anon, authenticated;

create function public.attendance_kiosk_code()
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not hrm_private.allowed(array['hrm.confidential']) then
    raise insufficient_privilege using message = 'Company HR permission required for the kiosk screen';
  end if;
  return to_jsonb(hrm_private.attendance_kiosk_code());
end $$;
revoke execute on function public.attendance_kiosk_code() from public, anon;
grant execute on function public.attendance_kiosk_code() to authenticated;

CREATE OR REPLACE FUNCTION public.attendance_punch(p_user_id uuid, p_device_id text, p_code text, p_claim_employee_id uuid DEFAULT NULL::uuid, p_lat double precision DEFAULT NULL::double precision, p_lng double precision DEFAULT NULL::double precision)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v jsonb; win int; slot bigint; ok boolean := false; i int;
  emp_id uuid; bound_emp uuid; existing_dev text; other_recent int; v_flags text[] := '{}';
  dist numeric := NULL; today_rows int; v_type text; nowtz timestamptz := now();
  today_d date := (now() at time zone 'Africa/Dar_es_Salaam')::date;
  local_time text := to_char(now() at time zone 'Africa/Dar_es_Salaam','HH24:MI');
  shift text; emp_name text; claimed_user uuid; claimed_email text; staff_id uuid;
BEGIN
  PERFORM public.assert_staff_caller();
  SELECT u.id INTO staff_id FROM public.users u
  WHERE u.is_active and auth.uid() is not null
    and (u.id = auth.uid() or lower(u.email) = lower(auth.jwt()->>'email'))
  ORDER BY (u.id = auth.uid()) DESC NULLS LAST, u.id LIMIT 1;
  IF staff_id IS NULL OR p_user_id IS DISTINCT FROM staff_id THEN
    RAISE insufficient_privilege USING MESSAGE = 'Attendance requires the signed-in staff identity';
  END IF;

  SELECT value::jsonb INTO v FROM system_settings WHERE key='attendance_kiosk';
  win := coalesce((v->>'window_s')::int, 45);
  shift := coalesce(v->>'shift_start','08:30');
  FOR i IN 0..1 LOOP
    slot := floor(extract(epoch from now())/win)::bigint - i;
    IF p_code = lpad((('x'||substr(md5((v->>'secret')||slot::text),1,8))::bit(32)::bigint % 1000000)::text,6,'0') THEN ok := true; END IF;
  END LOOP;
  IF NOT ok THEN RETURN jsonb_build_object('ok',false,'error','Code is wrong or expired. Read the current code from the shop screen.'); END IF;

  -- WHO IS PUNCHING comes from the LOGIN, not from a picker. If this login
  -- has no linked employee yet, a one-time claim welds it (both directions
  -- unique). Ever after, any client-sent employee id is ignored.
  SELECT id, full_name INTO emp_id, emp_name FROM hrm_employees
   WHERE user_id = staff_id AND is_active IS NOT FALSE;

  IF emp_id IS NULL THEN
    IF p_claim_employee_id IS NULL THEN
      RETURN jsonb_build_object('ok',false,'error','unlinked','needs_claim',true);
    END IF;
    SELECT user_id, full_name, email INTO claimed_user, emp_name, claimed_email FROM hrm_employees
     WHERE id = p_claim_employee_id AND is_active IS NOT FALSE;
    IF emp_name IS NULL THEN RETURN jsonb_build_object('ok',false,'error','Employee not found or inactive'); END IF;
    IF claimed_user IS NOT NULL THEN
      RETURN jsonb_build_object('ok',false,'error','That employee is already linked to a different login. Ask a manager.');
    END IF;
    IF nullif(trim(claimed_email), '') IS NOT NULL
       AND lower(trim(claimed_email)) IS DISTINCT FROM lower(auth.jwt()->>'email') THEN
      RETURN jsonb_build_object('ok', false, 'error', 'Choose the employee profile linked to your sign-in email.');
    END IF;
    BEGIN
      UPDATE hrm_employees SET user_id = staff_id WHERE id = p_claim_employee_id AND user_id IS NULL
        AND email IS NOT DISTINCT FROM claimed_email;
      IF NOT FOUND THEN RETURN jsonb_build_object('ok',false,'error','Link collided. Try again.'); END IF;
    EXCEPTION WHEN unique_violation THEN
      RETURN jsonb_build_object('ok',false,'error','Your login is already linked to another employee. Ask a manager.');
    END;
    emp_id := p_claim_employee_id;
  END IF;

  SELECT employee_id INTO bound_emp FROM hrm_devices WHERE device_id = p_device_id AND is_active;
  IF bound_emp IS NOT NULL AND bound_emp <> emp_id THEN
    RETURN jsonb_build_object('ok',false,'error','This phone is registered to another employee. Use your own phone.');
  END IF;
  IF bound_emp IS NULL THEN
    SELECT device_id INTO existing_dev FROM hrm_devices WHERE employee_id = emp_id AND is_active LIMIT 1;
    IF existing_dev IS NOT NULL THEN
      RETURN jsonb_build_object('ok',false,'error','Your name is already registered to a different phone. Punch from that phone, or ask a manager to re-assign your device.');
    END IF;
    BEGIN
      INSERT INTO hrm_devices (employee_id, device_id) VALUES (emp_id, p_device_id);
    EXCEPTION WHEN unique_violation THEN
      RETURN jsonb_build_object('ok',false,'error','Device registration collided. Try again.');
    END;
  END IF;

  SELECT count(*) INTO other_recent FROM hrm_attendance_punches
   WHERE device_id = p_device_id AND employee_id <> emp_id
     AND punched_at > nowtz - interval '10 minutes';
  IF other_recent > 0 THEN
    RETURN jsonb_build_object('ok',false,'error','This phone just punched someone else. One phone, one person.');
  END IF;
  IF p_lat IS NOT NULL AND (v->>'shop_lat') IS NOT NULL THEN
    dist := round((6371000 * acos(least(1.0,
      cos(radians((v->>'shop_lat')::float8))*cos(radians(p_lat))*cos(radians(p_lng)-radians((v->>'shop_lng')::float8))
      + sin(radians((v->>'shop_lat')::float8))*sin(radians(p_lat)))))::numeric, 0);
    IF dist > 300 THEN v_flags := array_append(v_flags, 'far_from_shop'); END IF;
  ELSIF p_lat IS NULL THEN
    v_flags := array_append(v_flags, 'no_gps');
  END IF;
  SELECT count(*) INTO today_rows FROM hrm_attendance_punches
   WHERE employee_id = emp_id
     AND (punched_at at time zone 'Africa/Dar_es_Salaam')::date = today_d;
  v_type := CASE WHEN today_rows = 0 THEN 'in' ELSE 'out' END;
  INSERT INTO hrm_attendance_punches (employee_id, device_id, punch_type, lat, lng, distance_m, flags, kiosk_code)
  VALUES (emp_id, p_device_id, v_type, p_lat, p_lng, dist, v_flags, p_code);
  IF v_type = 'in' THEN
    INSERT INTO hrm_attendance (employee_id, date, clock_in, entry_type, status, notes)
    VALUES (emp_id, today_d, local_time, 'work',
            CASE WHEN local_time > shift THEN 'late' ELSE 'present' END,
            CASE WHEN cardinality(v_flags) > 0 THEN 'phone check-in · ' || array_to_string(v_flags, ', ') ELSE 'phone check-in' END)
    ON CONFLICT DO NOTHING;
  ELSE
    UPDATE hrm_attendance SET clock_out = local_time,
      hours = round((extract(epoch from (local_time::time - clock_in::time))/3600.0)::numeric, 2)
    WHERE employee_id = emp_id AND date = today_d AND clock_in IS NOT NULL;
  END IF;
  RETURN jsonb_build_object('ok', true, 'type', v_type, 'time', local_time,
    'name', emp_name, 'flags', to_jsonb(v_flags), 'late', (v_type='in' AND local_time > shift));
END $function$;
revoke execute on function public.attendance_punch(uuid, text, text, uuid, double precision, double precision) from public, anon;
grant execute on function public.attendance_punch(uuid, text, text, uuid, double precision, double precision) to authenticated;
