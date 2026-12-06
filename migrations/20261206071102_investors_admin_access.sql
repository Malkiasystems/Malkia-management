-- With no permission keys the staff check requires the explicit super-admin
-- flag. It also requires an active signed-in staff member in the full workspace.
create function public.can_access_investors_hub() returns boolean
language sql stable security invoker set search_path = '' as $$
  select public.staff_can_post('{}'::text[])
$$;
revoke all on function public.can_access_investors_hub() from public, anon;
grant execute on function public.can_access_investors_hub() to authenticated;

alter policy financial_report_read on public.brands_investor_contributions
  using ((select public.can_access_investors_hub()));

alter policy financial_report_read on public.brands_shipment_updates
  using ((select public.can_access_investors_hub()));

alter policy opening_read on public.brands_opening_figures
  using ((select public.can_access_investors_hub()));

alter policy stock_read on public.brands_stock_costs
  using ((select public.can_access_investors_hub()));

alter policy direct_read on public.brands_direct_cost_entries
  using ((select public.can_access_investors_hub()));

alter policy stock_write on public.brands_stock_costs
  using ((select public.can_access_investors_hub()))
  with check ((select public.can_access_investors_hub()));

alter policy direct_write on public.brands_direct_cost_entries
  using ((select public.can_access_investors_hub()))
  with check ((select public.can_access_investors_hub()));

alter policy brands_product_edit on public.brands_report_products
  using ((select public.can_access_investors_hub()))
  with check ((select public.can_access_investors_hub()));

alter policy brands_product_add on public.brands_report_products
  with check ((select public.can_access_investors_hub()));

-- The wholesale sales filter still uses brands_product_receipts and the
-- read-only product selection. Investor reports and selection edits require admin.

create or replace function public.brands_investor_product_activity(p_from date,p_to date)
returns table(product_id uuid,product_name text,sku text,included boolean,receipt_date date,units numeric,resale_value numeric)
language plpgsql stable security invoker set search_path='' as $$
begin
  if not public.can_access_investors_hub() then
    raise insufficient_privilege using message='Investor reports require an administrator.';
  end if;
  if p_from is null or p_to is null or p_from>p_to then raise exception 'Invalid reporting period.'; end if;
  return query
  with receipts as materialized (select * from public.brands_product_receipts()), sold as (
    select l.product_id,sum(l.qty) as units,sum(coalesce(l.total,l.qty*l.unit_price,0)) as resale_value
    from public.vouchers v join public.customers c on c.id=v.customer_id
    join public.voucher_lines l on l.voucher_id=v.id join receipts r on r.product_id=l.product_id
    where c.customer_type='wholesale' and v.status='posted' and v.type in ('cash_sale','sales_invoice')
      and v.posting_date between p_from and p_to
      and (v.posting_date,coalesce(v.posted_at,v.created_at)) >= (r.receipt_date,r.received_at)
    group by l.product_id
  )
  select p.id,p.name::text,p.sku::text,coalesce(cfg.included,false),r.receipt_date,coalesce(sold.units,0::numeric),coalesce(sold.resale_value,0::numeric)
  from public.products p left join public.brands_report_products cfg on cfg.product_id=p.id
  left join receipts r on r.product_id=p.id left join sold on sold.product_id=p.id
  where p.is_active or cfg.included order by p.name,p.id;
end $$;

create or replace function public.brands_recharge_report(p_from date,p_to date) returns jsonb
language plpgsql stable security invoker set search_path=public,pg_temp as $$
begin
  if not public.can_access_investors_hub() then
    raise insufficient_privilege using message='Investor reports require an administrator.';
  end if;
  if p_from is null or p_to is null or p_from>p_to then raise exception 'Invalid reporting period.'; end if;
  return (select jsonb_build_object('amount',coalesce(sum(v.total_amount),0),'count',count(*),
    'refs',coalesce(jsonb_agg(v.ref),'[]'::jsonb))
    from vouchers v join suppliers s on s.id=v.supplier_id
    join journals j on j.id=v.journal_id
    where s.is_brands_intercompany and v.type='cash_payment' and v.status='posted' and j.status='posted'
      and v.tags @> array['brands_recharge'] and v.posting_date between p_from and p_to);
end $$;

create or replace function public.brands_trading_profit(p_from date,p_to date) returns jsonb
language plpgsql stable security invoker set search_path=public,pg_temp as $$
declare result jsonb;
begin
 if not public.can_access_investors_hub() then raise insufficient_privilege; end if;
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
