-- hrm_team_today() — what the dashboard's Team panel may say about today.
--
-- The panel showed "full house today" whenever nobody had an attendance row
-- marked on leave. It never looked at who had come in, and it ignored approved
-- leave requests, which do not write to the attendance sheet. It also read
-- hrm_attendance through the viewer's own access, and that table shows a member
-- only their own row unless they hold HR rights, so for most viewers the count
-- was wrong whatever the logic.
--
-- This function counts for the whole company and returns TOTALS ONLY
-- (no names, no ids), so it is safe for every staff member who can see the dashboard.
-- Each active employee is counted in exactly one state:
--   present     clocked in today, on time
--   late        clocked in today, late
--   on_leave    approved leave covers the day, or marked on leave, and they have
--               not clocked in (someone who came in anyway is present)
--   absent      marked absent
--   not_marked  nothing recorded for them yet
--
-- p_date is the viewer's local date; when omitted, today in East Africa Time.
-- Additive only: a new function. Run BEFORE the code (the code falls back to
-- the old two reads if this is missing, and then makes no "full house" claim).

create or replace function public.hrm_team_today(p_date date default null)
returns jsonb
language sql
stable
security definer
set search_path to 'public', 'pg_temp'
as $function$
  with ctx as (
    select public.is_staff() as ok,
           coalesce(p_date, (now() at time zone 'Africa/Dar_es_Salaam')::date) as d
  ),
  emp as (
    select e.id from hrm_employees e, ctx
    where ctx.ok and e.is_active is not false
  ),
  att as (
    -- One state per person even if the day has more than one row: a clock-in
    -- outranks a leave or absent mark.
    select distinct on (a.employee_id) a.employee_id, a.status
    from hrm_attendance a, ctx
    where a.date = ctx.d and a.employee_id in (select id from emp)
    order by a.employee_id,
      case a.status when 'present' then 1 when 'late' then 2 when 'on_leave' then 3 when 'absent' then 4 else 5 end
  ),
  lv as (
    select distinct l.employee_id from hrm_leave_requests l, ctx
    where l.status = 'approved' and ctx.d between l.start_date and l.end_date
      and l.employee_id in (select id from emp)
  ),
  st as (
    select case
             when a.status = 'present' then 'present'
             when a.status = 'late' then 'late'
             when a.status = 'on_leave' or lv.employee_id is not null then 'on_leave'
             when a.status = 'absent' then 'absent'
             else 'not_marked'
           end as state
    from emp e left join att a on a.employee_id = e.id left join lv on lv.employee_id = e.id
  )
  select jsonb_build_object(
    'date', (select d from ctx),
    'headcount',  (select count(*) from st),
    'present',    (select count(*) from st where state = 'present'),
    'late',       (select count(*) from st where state = 'late'),
    'on_leave',   (select count(*) from st where state = 'on_leave'),
    'absent',     (select count(*) from st where state = 'absent'),
    'not_marked', (select count(*) from st where state = 'not_marked'));
$function$;

revoke all on function public.hrm_team_today(date) from public, anon;
grant execute on function public.hrm_team_today(date) to authenticated;
