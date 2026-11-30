-- Run on the Malkia QA database as a database owner. Nothing is committed.
-- Use the staff role for all posting assertions. The temporary identity has no login.
begin;
set local lock_timeout='4s';
set local statement_timeout='18s';
select set_config('request.jwt.claims', jsonb_build_object('sub',gen_random_uuid(),'role','authenticated',
  'email','rollback-voucher-test@example.invalid')::text,true);
insert into public.users(id,email,full_name,is_active,permissions)
values(auth.uid(),'rollback-voucher-test@example.invalid','Rollback voucher test',true,array['inventory.accept_transfer','sales.create']);
set local role authenticated;
do $test$
declare
  prod products%rowtype; shop stock_locations%rowtype; depot stock_locations%rowtype;
  retail vouchers%rowtype; wholesale vouchers%rowtype; bank uuid; till uuid; start_qty numeric; depot_qty numeric;
  cs jsonb; si jsonb; items jsonb; r jsonb; again jsonb; tx jsonb; too_many int;
  k uuid:=gen_random_uuid(); transfer_ref text:='QA-STP-'||k; inv_ref text:='SI-QA-'||left(k::text,8);
begin
  select * into strict prod from products where sku='SUP-001';
  select * into strict shop from stock_locations where code='1001';
  select * into strict depot from stock_locations where code='1002';
  select * into strict retail from vouchers where ref='CS-10-3191' and type='cash_sale';
  select * into strict wholesale from vouchers where ref='SI-10-0403' and type='sales_invoice';
  select id into strict till from accounts where code='1010';
  select qty_on_hand into strict start_qty from product_locations where product_id=prod.id and location_id=shop.id;
  select qty_on_hand into strict depot_qty from product_locations where product_id=prod.id and location_id=depot.id;
  if start_qty<2 or depot_qty<1 then raise exception 'Not enough stock in the QA fixture.'; end if;
  if (select qty from stock_as_of(clock_timestamp()) where product_id=prod.id and location_code=shop.code)
    is distinct from start_qty then raise exception 'Opening bin mismatch'; end if;
  items:=jsonb_build_array(jsonb_build_object('product_id',prod.id,'qty',1,'price',15,'amount',15));
  cs:=jsonb_build_object('request_id',k,'date',current_date,'customer_name','TEST TRIAL','customer_id',retail.customer_id,
    'salesperson_id',retail.salesperson_id,'location_code',shop.code,'total',15,'subtotal',15,'payment_label','Cash',
    'lines',items,'payments',jsonb_build_array(jsonb_build_object('account_id',till,'amount',15,'label','Cash')));
  too_many:=floor(start_qty/2)::int+1;
  items:=jsonb_build_array((items->0)||jsonb_build_object('qty',too_many),(items->0)||jsonb_build_object('qty',too_many));
  begin
    perform post_cash_sale(cs||jsonb_build_object('subtotal',30,'total',30,'lines',items,'payments',
      jsonb_build_array(jsonb_build_object('account_id',till,'amount',30,'label','Cash'))));
    raise exception 'Test failed: oversale accepted';
  exception when others then if sqlerrm not like 'Insufficient combined stock%' then raise; end if; end;
  if exists(select 1 from vouchers where posting_request_id=k) then raise exception 'Failed sale left a voucher'; end if;

  -- Force the financial step to fail after stock has been deducted.
  begin
    perform post_cash_sale(cs||jsonb_build_object('payments',jsonb_build_array(
      jsonb_build_object('account_id',gen_random_uuid(),'amount',15,'label','QA'))));
    raise exception 'Test failed: invalid payment account accepted';
  exception when foreign_key_violation then null; end;
  if (select qty_on_hand from product_locations where product_id=prod.id and location_id=shop.id)<>start_qty
    or exists(select 1 from vouchers where posting_request_id=k) then raise exception 'Late failure left effects'; end if;
  select id into strict bank from accounts where code='1022' and is_active;
  cs:=cs||jsonb_build_object('payment_label','Cash + NMB','payment_split','{"Cash":5,"NMB":10}'::jsonb,
    'payments',jsonb_build_array(jsonb_build_object('account_id',till,'amount',5,'label','Cash'),jsonb_build_object('account_id',bank,'amount',10,'label','NMB')));
  begin
    perform post_cash_sale(cs||jsonb_build_object('payments',jsonb_build_array(jsonb_build_object('account_id',till,'amount',14))));
    raise exception 'Accepted a short tender';
  exception when others then if sqlerrm not ilike '%payment%' then raise; end if; end;
  r:=post_cash_sale(cs); again:=post_cash_sale(cs);
  if again->>'ref'<>r->>'ref' or again->>'replayed' is distinct from 'true' then raise exception 'Cash replay failed'; end if;
  if (select sum(qty) from item_ledger_entries where document_ref=r->>'ref' and product_id=prod.id) is distinct from -1::numeric
     or (select sum(l.debit-l.credit) from vouchers v join journal_lines l on l.journal_id=v.journal_id where v.ref=r->>'ref') is distinct from 0::numeric
     then raise exception 'Cash movement or journal mismatch'; end if;

  if not exists(select from vouchers v join journal_lines l on l.journal_id=v.journal_id
     where v.ref=r->>'ref' and v.payment_split='{"Cash":5,"NMB":10}'::jsonb and l.account_id=till and l.debit=5)
    or not exists(select from vouchers v join journal_lines l on l.journal_id=v.journal_id where v.ref=r->>'ref' and l.account_id=bank and l.debit=10)
    then raise exception 'Split payment allocation mismatch'; end if;
  si:=jsonb_build_object('request_id',gen_random_uuid(),'ref',inv_ref,'date',current_date,'customer_id',wholesale.customer_id,
    'salesperson_id',wholesale.salesperson_id,'location_code',depot.code,'posted_by','Rollback voucher test','subtotal',22500,
    'paid_now',10000,'paid_deposit_account_id',till,'pay_method','cash','lines',jsonb_build_array(
    jsonb_build_object('line_number',1,'product_id',prod.id,'name',prod.name,'qty',1,'price',22500,'amount',22500)));
  r:=post_sales_invoice(si); again:=post_sales_invoice(si);
  if (again->>'replayed') is distinct from 'true' or r->>'ref'<>again->>'ref' or r->>'receipt_ref'<>again->>'receipt_ref'
    or (r->>'remaining')::numeric<>12500 or (select qty_on_hand from product_locations where product_id=prod.id and location_id=depot.id)<>depot_qty-1 then
    raise exception 'Invoice or advance receipt replay failed'; end if;
  begin
    perform post_sales_invoice(si||jsonb_build_object('paid_now',0));
    raise exception 'Changed request accepted';
  exception when others then if sqlerrm not like 'This submission already posted%' then raise; end if; end;

  items:=jsonb_build_array(jsonb_build_object('productId',prod.id,'qty',too_many,'cost',10));
  tx:=dispatch_stock_transfer(transfer_ref,auth.uid(),shop.id,depot.id,items||items,'Rollback test');
  if tx->>'success' is distinct from 'false' or exists(select 1 from vouchers where ref=transfer_ref) then raise exception 'Transfer overdrew stock'; end if;
  items:=jsonb_build_array(jsonb_build_object('productId',prod.id,'qty',1,'cost',10));
  tx:=dispatch_stock_transfer(transfer_ref,auth.uid(),shop.id,depot.id,items,'Rollback test');
  if tx->>'success' is distinct from 'true' then raise exception 'Dispatch failed: %',tx; end if;
  r:=accept_stock_transfer((tx->>'transfer_id')::uuid,auth.uid());
  if r->>'success' is distinct from 'true' then raise exception 'Receipt failed: %',r; end if;
  if (select qty from stock_as_of(clock_timestamp()) where product_id=prod.id and location_code=shop.code) is distinct from start_qty-2
    or (select qty from stock_as_of(clock_timestamp()) where product_id=prod.id and location_code=depot.code) is distinct from depot_qty then
    raise exception 'Closing bin report mismatch'; end if;
end $test$;
rollback;
