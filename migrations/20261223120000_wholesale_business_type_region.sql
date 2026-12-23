-- Wholesale customer classification (Joe, 23 Dec 2026).
-- Business type replaces Corporate / Wholesaler on screen (the old `segment`
-- column is kept and untouched). Region and, for Dar es Salaam, area say where
-- the customer is. All three start empty: existing customers are filled in by
-- staff on the Classify screen, never guessed into the database.
-- The business-type list is mirrored in src/lib/customerClassification.ts.

alter table public.customers
  add column if not exists business_type text,
  add column if not exists region text,
  add column if not exists area text;

alter table public.customers drop constraint if exists customers_business_type_chk;
alter table public.customers add constraint customers_business_type_chk
  check (business_type is null or business_type in (
    'baby_shop', 'pharmacy', 'supermarket', 'mangi_shop', 'hospital_clinic',
    'cosmetics_shop', 'individual_reseller', 'distributor', 'other'));

create index if not exists customers_business_type_idx on public.customers (business_type) where business_type is not null;
create index if not exists customers_region_idx on public.customers (region) where region is not null;
