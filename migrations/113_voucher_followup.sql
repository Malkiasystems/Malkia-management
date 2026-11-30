-- Forward-only supplier invoice matching. Existing vouchers keep their recorded references.
alter table public.vouchers add column supplier_invoice_ref text,
  add column matched_grn_id uuid references public.vouchers(id);
create unique index supplier_posted_bill_number on public.vouchers(supplier_id,lower(trim(supplier_invoice_ref)))
  where type='purchase_invoice' and status='posted' and supplier_invoice_ref is not null;
create index vouchers_matched_grn on public.vouchers(matched_grn_id) where matched_grn_id is not null;

create function public.staff_can_post(required_keys text[], allow_stock boolean default false)
returns boolean language sql stable security definer set search_path=public,pg_temp as $$
  select exists(select from public.users u where u.is_active and auth.uid() is not null
    and (u.id=auth.uid() or lower(u.email)=lower(auth.jwt()->>'email'))
    and (allow_stock or coalesce(u.workspace_role,'full')<>'stock')
    and (u.permissions && required_keys or u.is_super_admin))
$$;
revoke all on function public.staff_can_post(text[],boolean) from public,anon;
grant execute on function public.staff_can_post(text[],boolean) to authenticated,service_role;

create function public.match_supplier_grn(p jsonb) returns uuid
language plpgsql security invoker set search_path=public,pg_temp as $$
declare grn vouchers%rowtype; bill_no text:=nullif(trim(p->>'supplier_ref'),''); grn_ref text:=nullif(trim(p->>'grn_ref'),'');
begin
  if bill_no is null or grn_ref is null then raise exception 'Enter the supplier invoice number and posted GRN reference.'; end if;
  if exists(select from vouchers where supplier_id=(p->>'party_id')::uuid and type='purchase_invoice' and status='posted'
    and id is distinct from (p->>'posting_voucher_id')::uuid and (lower(trim(supplier_invoice_ref))=lower(bill_no) or lower('Supplier ref '||bill_no)=any(string_to_array(lower(notes),' · ')))) then
    raise exception 'Supplier invoice % has already been posted.',bill_no; end if;
  select * into grn from vouchers where type='grn' and status='posted' and lower(ref)=lower(grn_ref)
    and supplier_id=(p->>'party_id')::uuid and posting_date<=(p->>'date')::date for update;
  if not found then raise exception 'No eligible posted GRN for this supplier and date.'; end if;
  if exists(select from vouchers where type='purchase_invoice' and status='posted' and matched_grn_id is null
    and id is distinct from (p->>'posting_voucher_id')::uuid and supplier_id=grn.supplier_id and lower('GRN '||grn.ref)=any(string_to_array(lower(notes),' · '))) then
    raise exception 'This GRN is referenced by an earlier bill. Review the remaining quantity before posting.'; end if;
  if exists(with received as (select product_id,sum(qty) qty,sum(total) value from voucher_lines where voucher_id=grn.id group by product_id),
    used as (select l.product_id,sum(l.qty) qty,sum(l.total) value from voucher_lines l join vouchers v on v.id=l.voucher_id
      where v.matched_grn_id=grn.id and v.status='posted' group by l.product_id),
    requested as (select product_id,sum(qty) qty,sum(round(qty*cost,2)) value from jsonb_to_recordset(p->'lines') l(product_id uuid,qty numeric,cost numeric) group by product_id)
    select from requested r left join received g using(product_id) left join used u using(product_id)
      where g.product_id is null or r.qty+coalesce(u.qty,0)>g.qty or r.value+coalesce(u.value,0)>g.value) then
    raise exception 'Bill items, quantities or values exceed the unbilled GRN.'; end if;
  return grn.id;
end $$;
revoke all on function public.match_supplier_grn(jsonb) from public,anon;
grant execute on function public.match_supplier_grn(jsonb) to authenticated;

-- Fail the migration on an unexpected function version rather than replacing a changed posting workflow.
create function pg_temp.voucher_patch(target regprocedure, old_fragment text, new_fragment text) returns void
language plpgsql as $$
declare def text:=pg_get_functiondef(target);
begin
  if strpos(def,old_fragment)=0 then raise exception 'Unexpected definition of % near %',target,left(old_fragment,80); end if;
  execute replace(def,old_fragment,new_fragment);
end $$;

select pg_temp.voucher_patch('post_trade_voucher(jsonb)', $$'purchase_invoice','cash_payment') or req$$,$$'purchase_invoice','cash_payment','debit_note') or req$$);
select pg_temp.voucher_patch('post_trade_voucher(jsonb)', $$perform assert_staff_caller();$$,$$
  perform assert_staff_caller();
  if not staff_can_post(case when kind='cash_receipt' then array['accounting.receipt'] when pending is not null then array['accounting.create','settings.approvals'] else array['accounting.create'] end) then
    raise insufficient_privilege using message='Missing voucher posting permission.'; end if;$$);
select pg_temp.voucher_patch('post_trade_voucher(jsonb)', $$if kind='cash_receipt' then
    cid:=party;$$,$$if kind in ('cash_receipt','debit_note') then
    cid:=party;$$);
select pg_temp.voucher_patch('post_trade_voucher(jsonb)', $$dr:=cash; cr:=ar; title:='Customer Receipt'; prefix:='RCP';
    if method is null or (method<>'cash' and extref is null) then raise exception 'Select a payment method and enter its reference.'; end if;
    if coalesce((p->>'override')::boolean,false) and not admin_user then raise exception 'Reference override requires a super admin.'; end if;$$,$$if kind='debit_note' then
      dr:=ar; select id into strict cr from accounts where code='4010' and is_active;
      title:='Debit Note'; prefix:='DN';
    else
      dr:=cash; cr:=ar; title:='Customer Receipt'; prefix:='RCP';
      if method is null or (method<>'cash' and extref is null) then raise exception 'Select a payment method and enter its reference.'; end if;
      if coalesce((p->>'override')::boolean,false) and not admin_user then raise exception 'Reference override requires a super admin.'; end if;
    end if;$$);
select pg_temp.voucher_patch('post_trade_voucher(jsonb)', $$if kind<>'purchase_invoice' then$$,$$if kind in ('cash_receipt','cash_payment') then$$);
select pg_temp.voucher_patch('post_trade_voucher(jsonb)', $$if kind='cash_receipt' then
    if jsonb_typeof$$,$$if kind='debit_note' then
    insert into customer_ledger_entries(customer_id,posting_date,document_type,document_ref,description,amount,remaining_amount,is_open,journal_id)
      values(cid,dt,'debit_note',doc,coalesce(notes_text,title),amt,amt,true,jid);
  elsif kind='cash_receipt' then
    if jsonb_typeof$$);
select pg_temp.voucher_patch('post_trade_voucher(jsonb)', $$customer_id=cid and document_type='invoice'$$,$$customer_id=cid and document_type in ('invoice','debit_note')$$);
select pg_temp.voucher_patch('post_trade_voucher(jsonb)', $$for row_item in select * from jsonb_to_recordset(p->'lines')$$,$$update vouchers set supplier_invoice_ref=trim(p->>'supplier_ref'),matched_grn_id=match_supplier_grn(p||jsonb_build_object('posting_voucher_id',vid)) where id=vid;
    for row_item in select * from jsonb_to_recordset(p->'lines')$$);
select pg_temp.voucher_patch('apply_trade_credit(text,uuid,uuid,uuid,numeric,uuid)', $$customer_id=p_party and document_type='invoice'$$,$$customer_id=p_party and document_type in ('invoice','debit_note')$$);
select pg_temp.voucher_patch('apply_trade_credit(text,uuid,uuid,uuid,numeric,uuid)', $$perform assert_staff_caller();$$,$$perform assert_staff_caller();
  if not staff_can_post(case when p_side='AR' then array['accounting.receipt'] else array['accounting.create'] end) then
    raise insufficient_privilege using message='Missing settlement permission.'; end if;$$);

select pg_temp.voucher_patch('post_stock_voucher(jsonb)', $$'purchase','grn','sales_return','credit_note','internal_use_return','opening_stock','import_receive') and leg.qty<0)$$,
  $$'purchase','grn','credit_note','internal_use_return','opening_stock','import_receive') and leg.qty<0)
      or (kind='sales_return' and leg.qty<0 and ((ctx->>'refund_method') is distinct from 'exchange' or leg.entry_type is distinct from 'sale'))$$);
select pg_temp.voucher_patch('post_stock_voucher(jsonb)', $$if tab='customer_ledger_entries' and kind<>'credit_note' then$$,
  $$if tab='customer_ledger_entries' and kind<>'credit_note' and not (kind='sales_return' and coalesce(ctx->>'refund_method','')='credit') then$$);
select pg_temp.voucher_patch('post_stock_voucher(jsonb)', $$when tab='vouchers' and kind in ('credit_note','internal_use','sales_return','stock_adjustment','kit_assembly')$$,
  $$when tab='vouchers' and kind='sales_return' then 'status posted_by posted_at journal_id customer_id'
        when tab='vouchers' and kind in ('credit_note','internal_use','stock_adjustment','kit_assembly')$$);
select pg_temp.voucher_patch('post_stock_voucher(jsonb)', $$if kind not in ('credit_note','cash_sale_edit','stock_count','import_receive')$$,$$
  if not staff_can_post(case
    when kind in ('purchase','grn') then array['inventory.grn','inventory.create']
    when kind in ('sales_return','cash_sale_edit') then array['sales.create']
    when kind in ('credit_note','purchase_return','import_receive') then array['accounting.create']
    when kind in ('stock_count','internal_use_return') then array['inventory.view']
    else array['inventory.adjust'] end, kind in ('purchase','grn','internal_use_return'))
    and not (coalesce(owner_op ? 'id',false) and owner_table='vouchers' and kind in ('credit_note','sales_return','internal_use','kit_assembly','stock_adjustment')
      and staff_can_post(array['settings.approvals']) and exists(select from approval_requests where reference_type='voucher' and reference_id=doc_id and status='approved'))
  then raise insufficient_privilege using message='Missing stock voucher posting permission.'; end if;
  if kind not in ('credit_note','cash_sale_edit','stock_count','import_receive')$$);

-- Recheck the configured AP at posting time, including purchases opened before an account change.
select pg_temp.voucher_patch('post_stock_voucher(jsonb)', $$update suppliers set balance_tzs=coalesce(balance_tzs,0)$$,$$
        if (row_data->>'amount_tzs')::numeric<>0 and not exists(
          select from suppliers s join accounts a on a.is_active and a.type='liability'
            and (a.id=s.ap_account_id or (s.ap_account_id is null and a.code='2010'))
          where s.id=(row_data->>'supplier_id')::uuid and
          (select coalesce(sum((x->'row'->>'credit')::numeric-(x->'row'->>'debit')::numeric),0)
           from jsonb_array_elements(ops) x where x->>'table'='journal_lines' and x->'row'->>'journal_id'=row_data->>'journal_id'
             and (x->'row'->>'account_id')::uuid=a.id)=(row_data->>'amount_tzs')::numeric
          for share of s) then raise exception 'Supplier payable account or amount has changed. Reload the voucher.'; end if;
        update suppliers set balance_tzs=coalesce(balance_tzs,0)$$);

select pg_temp.voucher_patch('post_cash_sale(jsonb)', $$perform assert_staff_caller();$$,$$perform assert_staff_caller();
  if not staff_can_post(array['sales.create']) then raise insufficient_privilege using message='Missing sales posting permission.'; end if;
  if not pod and exists(select from jsonb_to_recordset(payments) t(account_id uuid)
    where not exists(select from accounts a where a.id=t.account_id and a.is_active and a.category='Cash & Bank')) then
    raise foreign_key_violation using message='Select an active cash or bank account for each payment.'; end if;$$);
select pg_temp.voucher_patch('post_sales_invoice(jsonb)', $$if not wa_is_staff() then$$,$$if not staff_can_post(array['sales.create']) then$$);
select pg_temp.voucher_patch('get_trial_balance(date)', $$  RETURN QUERY$$,$$  IF auth.role() IS DISTINCT FROM 'service_role' AND NOT staff_can_post(array['reports.financials']) THEN
    RAISE insufficient_privilege USING message='Financial reports permission required.'; END IF;
  RETURN QUERY$$);
notify pgrst,'reload schema';

create or replace view public.trade_balance_discrepancies with (security_invoker=true) as
with totals as (
  select 'AR' side, customer_id party_id, sum(amount) statement_balance,
    sum(case when is_open then remaining_amount else 0 end) open_balance from customer_ledger_entries group by customer_id
  union all
  select 'AP', supplier_id, sum(amount_tzs),sum(case when is_open then remaining_amount else 0 end)
    from vendor_ledger_entries group by supplier_id
), parties as (
  select 'AR' side,id,coalesce(nullif(company,''),name) party_name,balance stored_balance from customers
  union all select 'AP',id,name,balance_tzs from suppliers
)
select p.side,p.id party_id,p.party_name,coalesce(p.stored_balance,0) stored_balance,
  coalesce(t.statement_balance,0) statement_balance,coalesce(t.open_balance,0) open_balance
from parties p left join totals t on (p.side,p.id)=(t.side,t.party_id)
where public.staff_can_post(array['reports.view']) and (coalesce(p.stored_balance,0)<>coalesce(t.statement_balance,0)
  or coalesce(t.statement_balance,0)<>coalesce(t.open_balance,0));

select pg_temp.voucher_patch('post_stock_voucher(jsonb)', $$subtotal total_amount payment_method payment_split status description notes$$,
  $$subtotal total_amount payment_method payment_split status description notes delivery_fee payment_ref deposit_account_id$$);
