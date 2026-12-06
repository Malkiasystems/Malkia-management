-- Freeze the group shown the December 6 pregnancy timing prompt.
create table public.circle_pregnancy_followup (
  id bigint generated always as identity primary key,
  user_id uuid unique references public.circle_profiles(user_id) on delete set null,
  completed_at timestamptz
);

alter table public.circle_pregnancy_followup enable row level security;
revoke all on public.circle_pregnancy_followup from public, anon, authenticated;

create function public.circle_record_pregnancy_followup()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update public.circle_pregnancy_followup
  set completed_at = now()
  where user_id = new.user_id and completed_at is null;
  return new;
end $$;
revoke all on function public.circle_record_pregnancy_followup() from public, anon, authenticated;

-- Creating the trigger locks the profiles table until this migration commits,
-- so a profile cannot change between taking the snapshot and enabling tracking.
create trigger circle_record_pregnancy_followup
after update of stage, due_date, last_period, cycle_length on public.circle_profiles
for each row when (
  new.stage = 'pregnancy' and
  (new.due_date is not null or (new.last_period is not null and new.cycle_length is null))
)
execute function public.circle_record_pregnancy_followup();

do $$
declare tracked integer;
begin
  insert into public.circle_pregnancy_followup (user_id)
  select user_id from public.circle_profiles
  where stage = 'pregnancy' and due_date is null
    and (last_period is null or cycle_length is not null)
    and not coalesce(is_test, false)
    and created_at <= '2026-12-06T07:42:07Z'::timestamptz;
  get diagnostics tracked = row_count;
  if tracked <> 10 then
    raise exception 'Expected 10 members in the Circle pregnancy follow-up, found %.', tracked;
  end if;
end $$;

create function public.circle_pregnancy_followup_counts()
returns json language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.circle_staff_can('crm.circle.members') then
    raise exception 'You do not have permission to see Circle members.' using errcode = '42501';
  end if;

  return (
    select json_build_object(
      'total', count(*),
      'completed', count(*) filter (where f.completed_at is not null),
      'missing', count(*) filter (where f.completed_at is null and p.stage = 'pregnancy'),
      'inactive', count(*) filter (where f.completed_at is null and p.stage is distinct from 'pregnancy')
    )
    from public.circle_pregnancy_followup f
    left join public.circle_profiles p on p.user_id = f.user_id
  );
end $$;

revoke all on function public.circle_pregnancy_followup_counts() from public, anon, authenticated;
grant execute on function public.circle_pregnancy_followup_counts() to authenticated;
