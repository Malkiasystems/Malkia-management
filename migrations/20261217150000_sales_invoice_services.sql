-- Services on sales invoices (17 Dec 2026).
--
-- A service (e.g. Delivery) is charged on a sales invoice but is not stock.
-- Services live in their own tables so that nothing that reads products or
-- product lines (stock value, reorder, counts, transfers, margin, the shop
-- website) ever sees them.
--
-- Money: each service names its account. Delivery goes to 2085 Delivery &
-- Shipping Float (passed on, not income). The customer still owes it: it is in
-- the invoice total, in AR and on the statement line.
-- vouchers.delivery_fee holds the pass-through part of a sales invoice, the
-- same column cash sales already use.

create table if not exists public.service_items (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  name text not null,
  default_price numeric not null default 0 check (default_price >= 0),
  account_id uuid not null references public.accounts(id),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  created_by text
);
alter table public.service_items enable row level security;
create policy service_items_staff on public.service_items for all to authenticated
  using ((select public.is_staff())) with check ((select public.is_staff()));
revoke all on public.service_items from anon, public;
grant select, insert, update on public.service_items to authenticated;

create table if not exists public.voucher_service_lines (
  id uuid primary key default gen_random_uuid(),
  voucher_id uuid not null references public.vouchers(id) on delete cascade,
  line_number int not null default 0,
  service_item_id uuid not null references public.service_items(id),
  description text not null,
  qty numeric not null check (qty > 0),
  unit_price numeric not null check (unit_price >= 0),
  total numeric not null check (total >= 0),
  account_id uuid not null references public.accounts(id),
  created_at timestamptz not null default now()
);
create index if not exists voucher_service_lines_voucher_idx on public.voucher_service_lines (voucher_id);
alter table public.voucher_service_lines enable row level security;
create policy voucher_service_lines_staff on public.voucher_service_lines for all to authenticated
  using ((select public.is_staff())) with check ((select public.is_staff()));
revoke all on public.voucher_service_lines from anon, public;
grant select, insert on public.voucher_service_lines to authenticated;

insert into public.service_items (code, name, default_price, account_id, created_by)
select 'SVC-001', 'Delivery', 0, a.id, 'system'
from public.accounts a where a.code = '2085'
on conflict (code) do nothing;

-- post_sales_invoice and verify_voucher_posting are changed by exact text
-- replacement of the live functions (each target must match exactly once, and
-- a function already changed is left alone). The full resulting text of
-- post_sales_invoice is kept beside this file for reference.

CREATE OR REPLACE FUNCTION public._replace_once(src text, f text, t text, label text)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
AS $function$
begin
  if (length(src) - length(replace(src, f, ''))) / length(f) <> 1 then
    raise exception 'patch %: expected exactly one match', label;
  end if;
  return replace(src, f, t);
end $function$
;

CREATE OR REPLACE FUNCTION public._psi_services_patch(d text)
 RETURNS text
 LANGUAGE plpgsql
 IMMUTABLE
AS $function$
declare
  r text := d;
  a int; b int;
begin
  if position('v_services' in r) > 0 then return r; end if;

  r := public._replace_once(r, $q$  v_dr numeric; v_cr numeric;
begin$q$, $q$  v_dr numeric; v_cr numeric;
  v_services    jsonb   := coalesce(p->'services', '[]'::jsonb);
  v_svc         record;
  v_svc_total   numeric := 0;   -- all service lines
  v_svc_pass    numeric := 0;   -- services whose money is not sales income (e.g. Delivery float)
  v_svc_rev_net numeric := 0;
  v_svc_note    text    := '';
begin$q$, '1 declare');

  r := public._replace_once(r, $q$  if jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then
    raise exception 'Add at least one product.';
  end if;$q$, $q$  if jsonb_typeof(v_lines) <> 'array' then raise exception 'Add at least one product.'; end if;
  if jsonb_typeof(v_services) <> 'array' then v_services := '[]'::jsonb; end if;
  if jsonb_array_length(v_lines) = 0 and jsonb_array_length(v_services) = 0 then
    raise exception 'Add at least one product or service.';
  end if;$q$, '2 empty check');

  r := public._replace_once(r, $q$  if v_subtotal <= 0 then raise exception 'Invoice total must be greater than zero.'; end if;$q$,
$q$  -- services: no stock, no cost; each one is credited to its own account
  for v_line in select * from jsonb_array_elements(v_services) loop
    v_qty := (v_line->>'qty')::numeric;
    v_amount := (v_line->>'amount')::numeric;
    select s.id, s.name, s.is_active, a.id as acc_id, a.type as acc_type into v_svc
      from service_items s left join accounts a on a.id = s.account_id
     where s.id = nullif(v_line->>'service_item_id', '')::uuid;
    if not found then raise exception 'A service on this invoice no longer exists.'; end if;
    if not v_svc.is_active then raise exception 'The service "%" has been switched off.', v_svc.name; end if;
    if v_svc.acc_id is null then raise exception 'The service "%" has no account set.', v_svc.name; end if;
    if v_qty is null or v_qty <= 0 then raise exception 'Quantity must be greater than zero (%).', v_svc.name; end if;
    if v_amount is null or v_amount <= 0 then raise exception 'Enter an amount for %.', v_svc.name; end if;
    v_svc_total := v_svc_total + v_amount;
    if v_svc.acc_type <> 'revenue' then v_svc_pass := v_svc_pass + v_amount; end if;
  end loop;
  if v_svc_total > 0 then
    select ' (incl. ' || string_agg(x.name || ' ' || to_char(x.amt, 'FM999,999,999,990'), ', ' order by x.name) || ')' into v_svc_note
    from (select s.name, sum((l->>'amount')::numeric) as amt
            from jsonb_array_elements(v_services) l join service_items s on s.id = nullif(l->>'service_item_id', '')::uuid
           group by s.name) x;
    v_svc_note := coalesce(v_svc_note, '');
  end if;
  v_subtotal := v_subtotal + v_svc_total;   -- from here on: the full amount the customer owes
  if v_subtotal <= 0 then raise exception 'Invoice total must be greater than zero.'; end if;$q$, '3 services check');

  r := public._replace_once(r, $q$  if v_vat_on then v_vat := round(v_subtotal * v_vat_rate / (100 + v_vat_rate)); end if;$q$,
    $q$  if v_vat_on then v_vat := round((v_subtotal - v_svc_pass) * v_vat_rate / (100 + v_vat_rate)); end if;$q$, '4 vat');

  a := position(E'  v_lineno := 2;\n' in r);
  b := position('  perform update_account_balance(jl.account_id, jl.debit, jl.credit)' in r);
  if a = 0 or b = 0 or b < a then raise exception 'patch 5: journal block not found'; end if;
  r := substr(r, 1, a - 1) || $q$  v_lineno := 1;
  insert into journal_lines (journal_id, line_number, account_id, description, debit, credit)
  values (v_journal, 1, v_ar, 'AR — ' || v_cust_name || ' — ' || v_ref, v_subtotal, 0);
  for v_line in select * from jsonb_array_elements(v_services) loop
    select s.name, s.account_id, a.type as acc_type into v_svc
      from service_items s join accounts a on a.id = s.account_id
     where s.id = (v_line->>'service_item_id')::uuid;
    v_amount := (v_line->>'amount')::numeric;
    if v_svc.acc_type = 'revenue' then
      if v_vat > 0 then v_amount := v_amount - round(v_amount * v_vat_rate / (100 + v_vat_rate)); end if;
      v_svc_rev_net := v_svc_rev_net + v_amount;
    end if;
    v_lineno := v_lineno + 1;
    insert into journal_lines (journal_id, line_number, account_id, description, debit, credit)
    values (v_journal, v_lineno, v_svc.account_id, v_svc.name || ' — ' || v_cust_name || ' — ' || v_ref, 0, v_amount);
  end loop;
  v_amount := v_net - v_svc_pass - v_svc_rev_net;   -- what is left is product revenue
  if v_amount <> 0 then
    v_lineno := v_lineno + 1;
    insert into journal_lines (journal_id, line_number, account_id, description, debit, credit)
    values (v_journal, v_lineno, v_revenue, 'Revenue — ' || v_ref, greatest(-v_amount, 0), greatest(v_amount, 0));
  end if;
  if v_vat > 0 then
    v_lineno := v_lineno + 1;
    insert into journal_lines (journal_id, line_number, account_id, description, debit, credit)
    values (v_journal, v_lineno, v_vat_acc, 'VAT — ' || v_ref, 0, v_vat);
  end if;
  if jsonb_array_length(v_lines) > 0 then
    insert into journal_lines (journal_id, line_number, account_id, description, debit, credit) values
      (v_journal, v_lineno + 1, v_cogs_acc, 'COGS — ' || v_ref, v_cogs, 0),
      (v_journal, v_lineno + 2, v_inv,      'Inventory out — ' || v_ref, 0, v_cogs);
  end if;

$q$ || substr(r, b);

  r := public._replace_once(r, $q$  -- 4. the customer $q$, $q$  -- 3b. service lines (kept apart from product lines; nothing here touches stock)
  for v_line in select * from jsonb_array_elements(v_services) loop
    select s.id, s.name, s.account_id into v_svc from service_items s where s.id = (v_line->>'service_item_id')::uuid;
    v_qty := (v_line->>'qty')::numeric;
    v_amount := (v_line->>'amount')::numeric;
    insert into voucher_service_lines (voucher_id, line_number, service_item_id, description, qty, unit_price, total, account_id)
    values (v_voucher, coalesce(nullif(v_line->>'line_number', '')::int, 0), v_svc.id,
            coalesce(nullif(btrim(v_line->>'name'), ''), v_svc.name), v_qty,
            coalesce(nullif(v_line->>'price', '')::numeric, round(v_amount / v_qty)), v_amount, v_svc.account_id);
  end loop;
  if v_svc_pass > 0 then
    update vouchers set delivery_fee = v_svc_pass where id = v_voucher;
  end if;

  -- 4. the customer $q$, '6 service lines');

  r := public._replace_once(r, $q$'Sales Invoice — ' || v_cust_name, v_subtotal, v_remaining, v_due$q$,
    $q$'Sales Invoice — ' || v_cust_name || v_svc_note, v_subtotal, v_remaining, v_due$q$, '7 statement line');

  r := public._replace_once(r, $q$  v_result := jsonb_build_object($q$, $q$  if (select count(*) from voucher_service_lines where voucher_id = v_voucher) <> jsonb_array_length(v_services) then
    raise exception 'Posting stopped: not every service line was saved.';
  end if;

  v_result := jsonb_build_object($q$, '8 final check');

  return r;
end $function$
;

revoke all on function public._replace_once(text, text, text, text) from public, anon, authenticated;
revoke all on function public._psi_services_patch(text) from public, anon, authenticated;

do $m$
declare d text;
begin
  execute public._psi_services_patch(pg_get_functiondef('public.post_sales_invoice'::regproc));

  d := pg_get_functiondef('public.verify_voucher_posting'::regproc);
  if position('voucher_service_lines' in d) = 0 then
    execute public._replace_once(d, 'END CASE;', $q$END CASE;

  -- A sales invoice that carries only services (e.g. a delivery charge on its
  -- own) has no product lines and moves no stock, by design.
  IF v_voucher.type = 'sales_invoice'
     AND NOT EXISTS (SELECT 1 FROM voucher_lines WHERE voucher_id = v_voucher.id)
     AND EXISTS (SELECT 1 FROM voucher_service_lines WHERE voucher_id = v_voucher.id) THEN
    v_expected_vlines := FALSE;
    v_expected_ledger := FALSE;
  END IF;$q$, 'verify');
  end if;
end $m$;

notify pgrst, 'reload schema';
