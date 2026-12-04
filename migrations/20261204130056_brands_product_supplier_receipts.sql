create table public.brands_report_products (
  product_id uuid primary key references public.products(id),
  included boolean not null,
  receipts_from date not null default date '2026-12-04'
);
alter table public.brands_report_products enable row level security;
revoke all on public.brands_report_products from public, anon, authenticated;
grant select, insert(product_id,included), update(included) on public.brands_report_products to authenticated;
create policy brands_product_read on public.brands_report_products for select to authenticated
  using ((select public.is_staff()));
create policy brands_product_add on public.brands_report_products for insert to authenticated
  with check ((select public.staff_can_post(array['reports.financials'])) and (select public.staff_can_post(array['inventory.edit'])));
create policy brands_product_edit on public.brands_report_products for update to authenticated
  using ((select public.staff_can_post(array['reports.financials'])) and (select public.staff_can_post(array['inventory.edit'])))
  with check ((select public.staff_can_post(array['reports.financials'])) and (select public.staff_can_post(array['inventory.edit'])));

insert into public.brands_report_products(product_id,included,receipts_from)
select id,true,case when sku='PAD-005' then date '0001-01-01' else date '2026-12-04' end
from public.products where sku in ('PAD-005','PAD-006','PAD-003');

create function public.brands_product_receipts()
returns table(product_id uuid, receipt_date date, received_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select distinct on (p.product_id) p.product_id,v.posting_date,coalesce(v.posted_at,v.created_at)
  from public.brands_report_products p
  join public.voucher_lines l on l.product_id=p.product_id
  join public.vouchers v on v.id=l.voucher_id
  join public.suppliers s on s.id=v.supplier_id
  where p.included and s.is_brands_intercompany and v.status='posted'
    and v.type in ('purchase','grn') and l.qty>0 and v.posting_date>=p.receipts_from
  order by p.product_id,v.posting_date,coalesce(v.posted_at,v.created_at),v.id
$$;
revoke all on function public.brands_product_receipts() from public,anon;
grant execute on function public.brands_product_receipts() to authenticated;

-- Resales are operational figures. Brands' own revenue is accounted for separately.
create function public.brands_investor_product_activity(p_from date,p_to date)
returns table(product_id uuid,product_name text,sku text,included boolean,receipt_date date,units numeric)
language plpgsql stable security invoker set search_path='' as $$
begin
  if not public.staff_can_post(array['reports.financials']) then
    raise insufficient_privilege using message='Financial reporting permission required.';
  end if;
  if p_from is null or p_to is null or p_from>p_to then raise exception 'Invalid reporting period.'; end if;
  return query
  with receipts as materialized (select * from public.brands_product_receipts()), sold as (
    select l.product_id,sum(l.qty) as units
    from public.vouchers v join public.customers c on c.id=v.customer_id
    join public.voucher_lines l on l.voucher_id=v.id join receipts r on r.product_id=l.product_id
    where c.customer_type='wholesale' and v.status='posted' and v.type in ('cash_sale','sales_invoice')
      and v.posting_date between p_from and p_to
      and (v.posting_date,coalesce(v.posted_at,v.created_at)) >= (r.receipt_date,r.received_at)
    group by l.product_id
  )
  select p.id,p.name::text,p.sku::text,coalesce(cfg.included,false),r.receipt_date,coalesce(sold.units,0::numeric)
  from public.products p left join public.brands_report_products cfg on cfg.product_id=p.id
  left join receipts r on r.product_id=p.id left join sold on sold.product_id=p.id
  where p.is_active or cfg.included order by p.name,p.id;
end $$;
revoke all on function public.brands_investor_product_activity(date,date) from public,anon;
grant execute on function public.brands_investor_product_activity(date,date) to authenticated;

create function public.set_brands_report_product(p_product_id uuid,p_included boolean) returns void
language sql security invoker set search_path='' as $$
  insert into public.brands_report_products(product_id,included) values(p_product_id,p_included)
  on conflict(product_id) do update set included=excluded.included
$$;
revoke all on function public.set_brands_report_product(uuid,boolean) from public,anon;
grant execute on function public.set_brands_report_product(uuid,boolean) to authenticated;
