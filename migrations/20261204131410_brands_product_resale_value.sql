drop function public.brands_investor_product_activity(date,date);
create function public.brands_investor_product_activity(p_from date,p_to date)
returns table(product_id uuid,product_name text,sku text,included boolean,receipt_date date,units numeric,resale_value numeric)
language plpgsql stable security invoker set search_path='' as $$
begin
  if not public.staff_can_post(array['reports.financials']) then
    raise insufficient_privilege using message='Financial reporting permission required.';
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
revoke all on function public.brands_investor_product_activity(date,date) from public,anon;
grant execute on function public.brands_investor_product_activity(date,date) to authenticated;
