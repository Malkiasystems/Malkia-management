-- Authenticated rollback-only checks using an existing stocked SKU. No notifications.
begin;
set local lock_timeout='4s';
set local statement_timeout='25s';
select set_config('request.jwt.claims',jsonb_build_object('sub',gen_random_uuid(),'role','authenticated','email','stock-check@example.invalid')::text,true);
insert into public.users(id,email,full_name,is_active,permissions) values(auth.uid(),'stock-check@example.invalid','Stock check',true,array['inventory.grn','inventory.adjust','inventory.view','accounting.create','sales.create']);
set local role authenticated;
create function pg_temp.entry(t text,r jsonb) returns jsonb language sql as $$
 select jsonb_build_object('table',t,'row',jsonb_build_object('id',gen_random_uuid())||r)
$$;
create function pg_temp.patch(t text,i uuid,r jsonb,e jsonb default '{}') returns jsonb language sql as $$
 select jsonb_build_object('table',t,'id',i,'row',r,'expected',e)
$$;
do $test$
declare
  id1 uuid; id2 uuid; loc uuid; supplier uuid; a uuid; b uuid; j uuid; v uuid; order_id_ uuid; shipment uuid; ol uuid; sl uuid;
  start_qty numeric; stock numeric; expected_qty numeric; left_ap numeric; amount numeric;
  name_ text; ref_ text; et text; dt text; leg jsonb; moves jsonb; ops jsonb; hdr jsonb; ctx jsonb; input jsonb;
  count_id_ uuid; count_line uuid; loan uuid; rc record; other_bin numeric; line_entry jsonb; old_stamp timestamptz;
begin
  select id into strict loc from stock_locations where code='1001';
  select id into strict id1 from products where sku='SUP-001';
  select id into strict id2 from products where id<>id1 and is_active limit 1;
  select id,balance_tzs into strict supplier,left_ap from suppliers where is_active limit 1;
  select id into strict a from accounts where code='1110'; select coalesce(s.ap_account_id,(select id from accounts where code='2010')) into strict b from suppliers s where s.id=supplier;
  select qty_on_hand into strict start_qty from product_locations where location_id=loc and product_id=id1;
  expected_qty:=start_qty;
  for rc in select * from (values ('purchase',2,'purchase'),('grn',1,'purchase'),('purchase_return',-2,'purchase_return'),('sales_return',1,'return'),('credit_note',1,'return'),('internal_use',-1,'internal_use'),('stock_adjustment',-1,'write_off'),('kit_assembly',-1,'assembly_out')) t(kind,q,entry_type) loop
    name_:=rc.kind; amount:=abs(rc.q)*10; ref_:='QA-'||name_||'-'||left(gen_random_uuid()::text,8); j:=gen_random_uuid(); v:=gen_random_uuid();
    hdr:=jsonb_build_object('id',v,'type',name_,'ref',ref_,'posting_date',current_date,'description','QA','status','posted','journal_id',j,'total_amount',amount);
    ops:=jsonb_build_array(pg_temp.entry('journals',jsonb_build_object('id',j,'ref','JV-'||ref_,'posting_date',current_date,'description','QA','journal_type',name_)),
      pg_temp.entry('journal_lines',jsonb_build_object('journal_id',j,'line_number',1,'account_id',case when name_='purchase_return' then b else a end,'debit',amount,'credit',0)),
      pg_temp.entry('journal_lines',jsonb_build_object('journal_id',j,'line_number',2,'account_id',case when name_='purchase_return' then a else b end,'debit',0,'credit',amount)));
    if name_='credit_note' then
      insert into vouchers(id,type,ref,description,posting_date,status) values(v,name_,ref_,'QA',current_date,'pending_approval');
      ops:=ops||pg_temp.patch('vouchers',v,jsonb_build_object('status','posted','journal_id',j));
    else ops:=ops||pg_temp.entry('vouchers',hdr); end if;
    ops:=ops||pg_temp.entry('voucher_lines',jsonb_build_object('voucher_id',v,'product_id',id1,'qty',abs(rc.q),'line_number',1,'unit_cost',10));
    if name_ in ('purchase','purchase_return') then
      ops:=ops||pg_temp.entry('vendor_ledger_entries',jsonb_build_object('journal_id',j,'supplier_id',supplier,'posting_date',current_date,
        'document_type',case name_ when 'purchase' then 'invoice' else 'credit_note' end,'document_ref',ref_,'amount_tzs',rc.q*10,'remaining_amount',rc.q*10,'is_open',true));
    end if;
    leg:=jsonb_build_object('product_id',id1,'location_id',loc,'qty',rc.q,'cost_amount',amount,'posting_date',current_date,'document_ref',ref_,'document_type',name_,'entry_type',rc.entry_type);
    moves:=jsonb_build_array(leg); ctx:='{}';
    if name_='kit_assembly' then ctx:='{"mode":"assemble"}'; moves:=moves||(leg||jsonb_build_object('product_id',id2,'qty',1,'entry_type','assembly_in')); end if;
    input:=jsonb_build_object('kind',name_,'context',ctx,'operations',ops,'movements',moves);
    if name_ in ('purchase_return','internal_use','stock_adjustment') then
      begin
        perform post_stock_voucher(input||jsonb_build_object('movements',jsonb_build_array(leg||jsonb_build_object('qty',-ceil(expected_qty/2)-1),leg||jsonb_build_object('qty',-ceil(expected_qty/2)-1))));
        raise exception 'Oversized voucher accepted';
      exception when others then if sqlerrm not like 'Insufficient stock%' then raise; end if; end;
    end if;
    if name_='purchase' then
      begin
        perform post_stock_voucher(input||jsonb_build_object('operations',ops||pg_temp.entry('journal_lines',jsonb_build_object('journal_id',j,'line_number',3,'account_id',a,'debit',1,'credit',0))));
        raise exception 'Unbalanced voucher accepted';
      exception when others then if sqlerrm not like '%balance%' or sqlerrm='Unbalanced voucher accepted' then raise; end if; end;
      if exists(select from vouchers where ref=ref_) or exists(select from item_ledger_entries where document_ref=ref_) then raise exception 'Partial purchase'; end if;
    end if;
    perform post_stock_voucher(input); expected_qty:=expected_qty+rc.q;
    if (select qty from stock_as_of(clock_timestamp()) where product_id=id1 and location_code='1001') is distinct from expected_qty or
       (select sum(qty) from item_ledger_entries where document_ref=ref_ and product_id=id1) is distinct from rc.q::numeric then raise exception 'Wrong stock for %',name_; end if;
  end loop;
  if (select coalesce(balance_tzs,0) from suppliers where id=supplier) is distinct from coalesce(left_ap,0) then raise exception 'AP movements incorrect'; end if;
  ref_:='QA-edit-'||left(gen_random_uuid()::text,8); v:=gen_random_uuid();
  select salesperson_id into strict j from vouchers where type='cash_sale' and salesperson_id is not null limit 1;
  insert into vouchers(id,type,ref,posting_date,description,status,salesperson_id) values(v,'cash_sale',ref_,current_date,'QA','posted',j) returning updated_at into old_stamp;
  insert into voucher_lines(voucher_id,product_id,qty,line_number) values(v,id1,1,1);
  insert into item_ledger_entries(product_id,location_id,location_code,document_type,entry_type,document_ref,posting_date,qty,cost_amount) values(id1,loc,'1001','cash_sale','sale',ref_,current_date,-1,10);
  input:=jsonb_build_object('kind','cash_sale_edit','context',jsonb_build_object('voucher_id',v,'updated_at',old_stamp),'movements','[]'::jsonb,
    'operations',jsonb_build_array(pg_temp.patch('vouchers',v,'{"description":"QA changed"}'),pg_temp.entry('voucher_lines',jsonb_build_object('voucher_id',v,'product_id',id1,'qty',3,'line_number',1))));
  perform post_stock_voucher(input); expected_qty:=expected_qty-2;
  if (select sum(qty) from item_ledger_entries where document_ref=ref_)<>-3 then raise exception 'Sale edit movement missing'; end if;

  -- A second edit preserves the promotional bottle and its original warehouse.
  insert into voucher_lines(voucher_id,product_id,qty,unit_cost,total,line_number,is_referral_giveaway) values(v,id2,1,10,0,2,true);
  select updated_at into old_stamp from vouchers where id=v;
  perform post_stock_voucher(jsonb_set(input,'{context,updated_at}',to_jsonb(old_stamp)));
  if not exists(select from voucher_lines where voucher_id=v and product_id=id2 and is_referral_giveaway and qty=1) then raise exception 'Gift was lost on edit'; end if;
  ref_:='QA-count-'||left(gen_random_uuid()::text,8);
  insert into stock_counts(ref,location_id,location_code,status) values(ref_,loc,'1001','open') returning id into count_id_;
  insert into stock_count_lines(count_id,product_id,system_qty,counted_qty,settled) values(count_id_,id1,expected_qty,expected_qty+1,false) returning id into count_line;
  leg:=leg||jsonb_build_object('qty',1,'entry_type','positive_adjustment','document_type','stock_adjustment','document_ref',ref_);
  perform post_stock_voucher(jsonb_build_object('kind','stock_count','context','{}'::jsonb,'movements',jsonb_build_array(leg),'operations',jsonb_build_array(pg_temp.patch('stock_count_lines',count_line,'{"settled":true}'),pg_temp.patch('stock_counts',count_id_,'{"status":"settled"}')))); expected_qty:=expected_qty+1;

  ref_:='QA-loan-'||left(gen_random_uuid()::text,8);
  insert into iu_loans(ref,product_id,location_id,qty_issued,qty_returned,status) values(ref_,id1,loc,1,0,'outstanding') returning id into loan;
  leg:=leg||jsonb_build_object('document_ref',ref_,'document_type','internal_use');
  perform post_stock_voucher(jsonb_build_object('kind','internal_use_return','context','{}'::jsonb,'movements',jsonb_build_array(leg),'operations',jsonb_build_array(pg_temp.patch('iu_loans',loan,'{"qty_returned":1,"status":"returned"}','{"qty_returned":0}'))));expected_qty:=expected_qty+1;

  ref_:='QA-import-'||left(gen_random_uuid()::text,8);
  insert into import_orders(ref,status) values(ref_,'shipped') returning id into order_id_;
  insert into import_order_lines(order_id,product_id,description,qty,qty_received) values(order_id_,id1,'QA',1,0) returning id into ol;
  insert into import_shipments(order_id,status) values(order_id_,'in_transit') returning id into shipment;
  insert into import_shipment_lines(shipment_id,order_line_id,qty_shipped,qty_received) values(shipment,ol,1,0) returning id into sl;
  leg:=leg||jsonb_build_object('document_ref',ref_||'-RCV1','document_type','grn','entry_type','purchase');
  perform post_stock_voucher(jsonb_build_object('kind','import_receive','context',jsonb_build_object('shipment_id',shipment,'absorbed',0,'date',current_date,'freight',0),'movements',jsonb_build_array(leg),
    'operations',jsonb_build_array(pg_temp.patch('import_shipment_lines',sl,'{"qty_received":1}','{"qty_received":0}'),pg_temp.patch('import_order_lines',ol,'{"qty_received":1}','{"qty_received":0}'))));expected_qty:=expected_qty+1;
  if (select status from import_orders where id=order_id_)<>'received' then raise exception 'Import status incorrect'; end if;
  ref_:='QA-direct-'||left(gen_random_uuid()::text,8); shipment:=gen_random_uuid();sl:=gen_random_uuid();
  insert into import_orders(ref,status) values(ref_,'shipped') returning id into order_id_;
  insert into import_order_lines(order_id,product_id,description,qty,qty_received) values(order_id_,id1,'QA',2,0) returning id into ol;
  leg:=leg||jsonb_build_object('document_ref',ref_||'-RCV1');
  ctx:=jsonb_build_object('shipment_id',shipment,'direct_order_id',order_id_,'shipment_number',1,'direct_lines',jsonb_build_array(jsonb_build_object('id',sl,'order_line_id',ol,'qty',1)),'absorbed',0,'freight',0,'date',current_date);
  ops:=jsonb_build_array(pg_temp.patch('import_shipment_lines',sl,'{"qty_received":1}','{"qty_received":0}'),pg_temp.patch('import_order_lines',ol,'{"qty_received":1}','{"qty_received":0}'));
  perform post_stock_voucher(jsonb_build_object('kind','import_receive','context',ctx,'movements',jsonb_build_array(leg),'operations',ops));expected_qty:=expected_qty+1;
  if (select status from import_orders where id=order_id_)<>'partially_received' then raise exception 'Direct partial receipt misclassified'; end if;
  if not exists(select 1 from vouchers where type='opening_stock') then
    ref_:='QA-opening-'||left(gen_random_uuid()::text,8);
    ops:=jsonb_build_array(pg_temp.entry('vouchers',jsonb_build_object('type','opening_stock','ref',ref_,'description','QA','posting_date',current_date,'status','posted')));
    leg:=leg||jsonb_build_object('document_type','opening_stock','entry_type','opening_stock','qty',expected_qty+3,'document_ref',ref_);
    perform post_stock_voucher(jsonb_build_object('kind','opening_stock','context','{}'::jsonb,'movements',jsonb_build_array(leg),'operations',ops)); expected_qty:=expected_qty+3;
  end if;
  if (select qty from stock_as_of(clock_timestamp()) where product_id=id1 and location_code='1001') is distinct from expected_qty then raise exception 'Closing bin mismatch'; end if;
  if (select qty_on_hand from products where id=id1) is distinct from (select sum(qty_on_hand) from product_locations where product_id=id1) then raise exception 'Closing product mismatch'; end if;
end $test$;
rollback;
