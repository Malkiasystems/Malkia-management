create table public.brands_opening_figures (
  item text primary key, kind text not null check(kind in ('revenue','cogs','expense','asset')), amount numeric(16,2) not null check(amount>=0)
);
create table public.brands_stock_costs (
  product_id uuid not null references public.products, source_ref text not null check(source_ref=upper(trim(source_ref)) and source_ref<>''),
  received_on date not null check(received_on>=date '2026-12-04'), packs numeric not null check(packs>0),
  landed_value numeric(16,2) not null check(landed_value>0), returned boolean not null default false,
  primary key(product_id,source_ref)
);
create table public.brands_direct_cost_entries (
  ref text primary key check(ref=upper(trim(ref)) and ref<>''), spent_on date not null check(spent_on>=date '2026-12-04'),
  narration text not null check(trim(narration)<>''), amount numeric(16,2) not null check(amount<>0)
);
alter table public.brands_opening_figures enable row level security;
alter table public.brands_stock_costs enable row level security;
alter table public.brands_direct_cost_entries enable row level security;
revoke all on public.brands_opening_figures,public.brands_stock_costs,public.brands_direct_cost_entries from public,anon,authenticated;
grant select on public.brands_opening_figures,public.brands_stock_costs,public.brands_direct_cost_entries to authenticated;
grant insert,update on public.brands_stock_costs,public.brands_direct_cost_entries to authenticated;
create policy opening_read on public.brands_opening_figures for select to authenticated using ((select public.staff_can_post(array['reports.financials'])));
create policy stock_read on public.brands_stock_costs for select to authenticated using ((select public.staff_can_post(array['reports.financials'])));
create policy direct_read on public.brands_direct_cost_entries for select to authenticated using ((select public.staff_can_post(array['reports.financials'])));
create policy stock_write on public.brands_stock_costs for all to authenticated using
 ((select public.staff_can_post(array['reports.financials'])) and (select public.staff_can_post(array['accounting.create'])))
 with check ((select public.staff_can_post(array['reports.financials'])) and (select public.staff_can_post(array['accounting.create'])));
create policy direct_write on public.brands_direct_cost_entries for all to authenticated using
 ((select public.staff_can_post(array['reports.financials'])) and (select public.staff_can_post(array['accounting.create'])))
 with check ((select public.staff_can_post(array['reports.financials'])) and (select public.staff_can_post(array['accounting.create'])));

create function public.brands_trading_profit(p_from date,p_to date) returns jsonb
language plpgsql stable security invoker set search_path=public,pg_temp as $$
declare result jsonb;
begin
 if not staff_can_post(array['reports.financials']) then raise insufficient_privilege; end if;
 if p_from is null or p_to is null or p_to<p_from then raise exception 'Invalid reporting period'; end if;
 -- The opening summary ends at the agreed handover. Backdated historical
 -- vouchers and goods receipts already billed through a purchase invoice are excluded.
 with trades as materialized (
   select v.id,v.ref,v.posting_date dt,coalesce(v.posted_at,v.created_at) posted,
     cfg.product_id,p.name,l.id line,v.type='purchase_return' returned,abs(l.qty) qty,
     case when v.type='purchase_return' then -1 else 1 end *
       case when p.sku='PAD-005' then abs(l.qty)*340000/24
       else abs(coalesce(l.subtotal,l.total,l.qty*l.unit_cost)) end revenue
   from vouchers v join suppliers s on s.id=v.supplier_id and s.is_brands_intercompany
   join voucher_lines l on l.voucher_id=v.id join brands_report_products cfg on cfg.product_id=l.product_id and cfg.included
   join products p on p.id=l.product_id
   where v.status='posted' and v.type in ('purchase','purchase_invoice','purchase_return') and l.qty<>0
     and v.posting_date between greatest(date '2026-12-04',cfg.receipts_from) and p_to
     and coalesce(v.posted_at,v.created_at)>=timestamptz '2026-12-04 16:30:00+03'
 ), returns as (
   select product_id,ref,dt,sum(qty) qty from trades where returned group by product_id,ref,dt
 ), lots as (
   select b.*,sum(b.packs) over(partition by b.product_id order by b.received_on,b.source_ref) hi
   from brands_stock_costs b left join returns r on r.product_id=b.product_id and r.ref=b.source_ref and r.dt=b.received_on and r.qty=b.packs
   where b.received_on<=p_to and (not b.returned or r.ref is not null)
 ), sales as (
   select t.*,sum(qty) over(partition by product_id order by dt,posted,id,line) hi from trades t where not returned
 ), priced as (
   select t.ref,t.name,t.dt,t.qty,t.revenue, cost.value,coalesce(cost.covered,0) = t.qty ok
   from sales t left join lateral (
     select sum(overlap.qty) covered,sum(overlap.qty*b.landed_value/b.packs) value
     from lots b cross join lateral (select greatest(0,least(t.hi,b.hi)-greatest(t.hi-t.qty,b.hi-b.packs)) qty) overlap
     where b.product_id=t.product_id and b.received_on<=t.dt and b.hi>t.hi-t.qty and b.hi-b.packs<t.hi
   ) cost on true
   union all
   select t.ref,t.name,t.dt,-t.qty,t.revenue,-b.landed_value*t.qty/b.packs,b.source_ref is not null
   from trades t left join lots b on b.returned and b.product_id=t.product_id and b.source_ref=t.ref where t.returned
 ), period as (select * from priced where dt>=p_from),
 recharges as (
   select v.ref,v.total_amount amount from vouchers v join suppliers s on s.id=v.supplier_id and s.is_brands_intercompany
   join journals j on j.id=v.journal_id and j.status='posted'
   where v.tags @> array['brands_recharge'] and v.type='cash_payment' and v.status='posted'
     and v.posting_date between greatest(date '2026-12-04',p_from) and p_to
     and coalesce(v.posted_at,v.created_at)>=timestamptz '2026-12-04 16:30:00+03'
 ), direct as (
   select d.* from brands_direct_cost_entries d where d.spent_on between p_from and p_to
   and not exists(select from vouchers v where upper(v.ref)=d.ref and v.status='posted' and v.tags @> array['brands_recharge'])
 )
 select jsonb_build_object(
  'sales',coalesce((select round(sum(revenue),2) from period),0),
  'cogs',case when exists(select from period where not ok or revenue is null) then null else coalesce((select round(sum(value),2) from period),0) end,
  'issues',coalesce((select jsonb_agg(distinct ref||' · '||name) from period where not ok or revenue is null),'[]'),
  'vouchers',coalesce((select jsonb_agg(jsonb_build_object('ref',ref,'name',name,'qty',qty,'amount',round(revenue,2)) order by dt,ref) from period),'[]'),
  'direct',coalesce((select sum(amount) from direct),0), 'recharges',coalesce((select sum(amount) from recharges),0),
  'refs',coalesce((select jsonb_agg(ref) from (select ref from period union select ref from recharges union select ref from direct) r),'[]'),
  'opening',coalesce((select jsonb_agg(to_jsonb(h) order by kind,item) from brands_opening_figures h),'[]')
 ) into result;
 return result;
end $$;
revoke all on function public.brands_trading_profit(date,date) from public,anon;
grant execute on function public.brands_trading_profit(date,date) to authenticated;
