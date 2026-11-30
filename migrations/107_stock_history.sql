-- Capture bin balances from this release forward. Older dates still use recorded movements.
create table public.stock_history_origin (
  singleton boolean primary key default true check (singleton),
  started_at timestamptz not null
);
create table public.stock_bin_changes (
  product_id uuid not null, location_id uuid, location_code text not null,
  recorded_at timestamptz not null, delta numeric not null
);
create index stock_bin_changes_at on public.stock_bin_changes(recorded_at);
alter table public.stock_history_origin enable row level security;
alter table public.stock_bin_changes enable row level security;
revoke all on public.stock_history_origin, public.stock_bin_changes from public, anon, authenticated;
grant select on public.stock_history_origin, public.stock_bin_changes to authenticated;
create policy staff_read on public.stock_history_origin for select to authenticated using ((select public.wa_is_staff()));
create policy staff_read on public.stock_bin_changes for select to authenticated using ((select public.wa_is_staff()));

lock table public.product_locations in share row exclusive mode;
insert into public.stock_history_origin(started_at) values(clock_timestamp());
insert into public.stock_bin_changes(product_id,location_id,location_code,recorded_at,delta)
select b.product_id,b.location_id,coalesce(l.code,b.location_code,'—'),o.started_at,b.qty_on_hand
from public.product_locations b left join public.stock_locations l on l.id=b.location_id
cross join public.stock_history_origin o where b.qty_on_hand <> 0;

create function public.track_stock_bin_change() returns trigger language plpgsql security definer set search_path='' as $$
declare at_time timestamptz := clock_timestamp();
begin
  if tg_op='UPDATE' then
    if (new.product_id,new.location_id,new.location_code) is not distinct from (old.product_id,old.location_id,old.location_code) then
      if new.qty_on_hand is distinct from old.qty_on_hand then
        insert into public.stock_bin_changes values(new.product_id,new.location_id,coalesce(new.location_code,'—'),at_time,coalesce(new.qty_on_hand,0)-coalesce(old.qty_on_hand,0));
      end if;
      return null;
    end if;
  end if;
  if tg_op in ('DELETE','UPDATE') then
    insert into public.stock_bin_changes values(old.product_id,old.location_id,coalesce(old.location_code,'—'),at_time,-coalesce(old.qty_on_hand,0));
  end if;
  if tg_op in ('INSERT','UPDATE') then
    insert into public.stock_bin_changes values(new.product_id,new.location_id,coalesce(new.location_code,'—'),at_time,coalesce(new.qty_on_hand,0));
  end if;
  return null;
end $$;
revoke all on function public.track_stock_bin_change() from public, anon, authenticated;
create trigger track_stock_bin_change after insert or update or delete on public.product_locations
for each row execute function public.track_stock_bin_change();

create or replace function public.stock_as_of(p_ts timestamptz)
returns table(product_id uuid, location_code text, qty numeric)
language sql stable set search_path=public as $$
  with origin as (select started_at from stock_history_origin)
  select b.product_id,coalesce(l.code,b.location_code),sum(b.delta)
    from stock_bin_changes b left join stock_locations l on l.id=b.location_id
    where p_ts >= (select started_at from origin) and b.recorded_at<=p_ts
    group by 1,2 having sum(b.delta)<>0
  union all
  select i.product_id,coalesce(l.code,i.location_code,'—'),sum(i.qty)
    from item_ledger_entries i left join stock_locations l on l.id=i.location_id
    where p_ts < (select started_at from origin) and i.created_at<=p_ts and i.product_id is not null
    group by 1,2 having sum(i.qty)<>0
$$;
revoke all on function public.stock_as_of(timestamptz) from public, anon;
grant execute on function public.stock_as_of(timestamptz) to authenticated;

-- Match the existing product_locations roll-up trigger. Only rebuild derived
-- totals for products already allocated to bins; leave source balances intact.
update public.products p set qty_on_hand=b.total
from (select product_id,sum(qty_on_hand) total from public.product_locations group by product_id) b
where p.id=b.product_id and p.qty_on_hand is distinct from b.total;
