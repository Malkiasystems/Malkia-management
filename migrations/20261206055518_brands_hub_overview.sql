create table public.brands_investor_contributions (
  investor text primary key,
  share_class text check (share_class in ('A','B')),
  subscribed_shares integer not null check (subscribed_shares>0),
  price_per_share numeric not null check (price_per_share>0),
  cash_paid numeric not null check (cash_paid>=0),
  noncash_paid numeric not null check (noncash_paid>=0),
  note text not null default '',
  check (cash_paid+noncash_paid<=subscribed_shares*price_per_share)
);
create table public.brands_shipment_updates (
  shipment text primary key, as_of date not null, contents text not null,
  paid numeric not null check (paid>=0), supplier_due numeric check (supplier_due>=0),
  freight_estimate numeric check (freight_estimate>=0),
  customs_low numeric check (customs_low>=0), customs_high numeric check (customs_high>=customs_low),
  note text not null default ''
);
alter table public.brands_investor_contributions enable row level security;
alter table public.brands_shipment_updates enable row level security;
revoke all on public.brands_investor_contributions, public.brands_shipment_updates from public,anon,authenticated;
grant select on public.brands_investor_contributions, public.brands_shipment_updates to authenticated;
create policy financial_report_read on public.brands_investor_contributions for select to authenticated using ((select public.staff_can_post(array['reports.financials'])));
create policy financial_report_read on public.brands_shipment_updates for select to authenticated using ((select public.staff_can_post(array['reports.financials'])));
