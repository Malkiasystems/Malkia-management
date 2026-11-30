-- Forward-only posting. Existing vouchers and item movements are never backfilled.
alter table public.item_ledger_entries drop constraint item_ledger_entries_document_type_check,
  add constraint item_ledger_entries_document_type_check check(document_type in
  ('cash_sale','sales_invoice','grn','purchase','credit_note','sales_return','purchase_return','stock_transfer','stock_adjustment','opening_stock','data_import','backfill','internal_use','kit_assembly'));
alter table public.vendor_ledger_entries drop constraint vendor_ledger_entries_document_type_check,
  add constraint vendor_ledger_entries_document_type_check check(document_type in ('invoice','credit_note','payment','refund','cash_purchase'));

-- The existing restrictive staff policy also needs a permissive policy for the intended actions.
create policy iu_staff_read on public.iu_loans for select to authenticated using ((select public.is_staff()));
create policy iu_staff_issue on public.iu_loans for insert to authenticated with check ((select public.is_staff()));
create policy iu_staff_return on public.iu_loans for update to authenticated using ((select public.is_staff())) with check ((select public.is_staff()));

create function public.post_stock_voucher(p jsonb) returns void
language plpgsql security invoker set search_path=public,pg_temp as $$
declare
  kind text:=p->>'kind'; ctx jsonb:=p->'context'; moves jsonb:=p->'movements'; ops jsonb:=p->'operations';
  op jsonb; row_data jsonb; expected jsonb; tab text; allowed text; cols text; assignments text; affected integer;
  rid uuid; actor users%rowtype; v vouchers%rowtype; prod products%rowtype; loc stock_locations%rowtype;
  leg record; line record; journal_ids uuid[]:='{}'; jid uuid; old_qty numeric; delta numeric; gifts jsonb; gift_value numeric; next_line integer; gift_acct uuid; inventory_acct uuid;
  doc_id uuid; doc_ref text; owner_op jsonb; owner_table text; sh import_shipments%rowtype; ord import_orders%rowtype; edit_location uuid; edit_locations integer;
begin
  perform assert_staff_caller();
  select * into strict actor from users u where u.is_active and
    (u.id=auth.uid() or lower(u.email)=lower(auth.jwt()->>'email')) order by (u.id=auth.uid()) desc limit 1;
  if kind is null or kind not in ('purchase','grn','purchase_return','sales_return','credit_note','internal_use','stock_adjustment','kit_assembly','opening_stock','stock_count','internal_use_return','import_receive','cash_sale_edit')
    or jsonb_typeof(moves) is distinct from 'array' or jsonb_typeof(ops) is distinct from 'array' then raise exception 'Invalid stock voucher'; end if;
  owner_table:=case kind when 'stock_count' then 'stock_counts' when 'internal_use_return' then 'iu_loans' when 'import_receive' then 'import_order_lines' else 'vouchers' end;
  if kind<>'import_receive' then
    if (select count(*) from jsonb_array_elements(ops) x where x->>'table'=owner_table)<>1 then raise exception 'A single posting document is required'; end if;
    select x into owner_op from jsonb_array_elements(ops) x where x->>'table'=owner_table;
    doc_id:=coalesce((owner_op->>'id')::uuid,(owner_op->'row'->>'id')::uuid);
    if owner_table='vouchers' then
      if owner_op ? 'id' then
        select ref into strict doc_ref from vouchers where id=doc_id and type=case when kind='cash_sale_edit' then 'cash_sale' else kind end for update;
      else doc_ref:=owner_op->'row'->>'ref'; end if;
    elsif owner_table='iu_loans' then
      select ref into strict doc_ref from iu_loans where id=doc_id and status='outstanding' and (owner_op->'row'->>'qty_returned')::numeric<=qty_issued for update;
    else
      select ref into strict doc_ref from stock_counts where id=doc_id and status<>'settled' for update;
    end if;
  end if;
  if kind not in ('credit_note','cash_sale_edit','stock_count','import_receive') and jsonb_array_length(moves)=0 then raise exception 'Add a stock movement first'; end if;
  if kind='opening_stock' then
    perform pg_advisory_xact_lock(hashtext('opening_stock'));
    if exists(select 1 from vouchers where type='opening_stock') then raise exception 'Opening stock already posted'; end if;
  end if;
  if kind='import_receive' then
    if ctx->>'direct_order_id' is not null then
      select * into strict ord from import_orders where id=(ctx->>'direct_order_id')::uuid for update;
      if exists(select 1 from import_shipments where order_id=ord.id and shipment_number=(ctx->>'shipment_number')::int) then raise exception 'Shipment already exists. Reload this order.'; end if;
      insert into import_shipments(id,order_id,shipment_number,method,agent_name,ship_date,freight_cost_tzs,freight_paid,status,notes)
        values((ctx->>'shipment_id')::uuid,ord.id,(ctx->>'shipment_number')::int,'direct','',(ctx->>'date')::date,0,false,'in_transit','Auto-created by direct Receive Goods');
      for line in select * from jsonb_to_recordset(ctx->'direct_lines') as l(id uuid,order_line_id uuid,qty numeric) loop
        if line.qty<=0 or not exists(select 1 from import_order_lines where id=line.order_line_id and order_id=ord.id) then raise exception 'Invalid direct receipt line'; end if;
        insert into import_shipment_lines(id,shipment_id,order_line_id,qty_shipped,qty_received) values(line.id,(ctx->>'shipment_id')::uuid,line.order_line_id,line.qty,0);
      end loop;
    end if;
    select * into strict sh from import_shipments where id=(ctx->>'shipment_id')::uuid for update;
    select * into strict ord from import_orders where id=sh.order_id for update;
    if sh.status='received' or ord.status in ('closed','voided') or coalesce(ord.other_costs_absorbed_tzs,0)<>(ctx->>'absorbed')::numeric then raise exception 'Shipment changed. Reload before receiving.'; end if;
  end if;
  if kind='cash_sale_edit' then
    select * into strict v from vouchers where id=(ctx->>'voucher_id')::uuid and type='cash_sale' for update;
    if v.updated_at is distinct from (ctx->>'updated_at')::timestamptz then raise exception 'Sale changed. Reopen it before editing.'; end if;
    select jsonb_agg(to_jsonb(vl) order by line_number),coalesce(sum(qty*unit_cost),0) into gifts,gift_value
      from voucher_lines vl where voucher_id=v.id and is_referral_giveaway;
    -- A sale has one original warehouse. Never guess a location from the cashier's current selection.
    select count(distinct coalesce(i.location_id,l.id)), (array_agg(coalesce(i.location_id,l.id)) filter(where coalesce(i.location_id,l.id) is not null))[1]
      into edit_locations,edit_location from item_ledger_entries i left join stock_locations l on l.code=i.location_code
      where i.document_type='cash_sale' and i.document_ref=v.ref;
    select coalesce(jsonb_agg(jsonb_build_object('product_id',s.product_id,'qty',s.q,
      'location_id',edit_location,'cost_amount',abs(s.q)*pr.cost_price,'document_type','cash_sale','entry_type',case when s.q>0 then 'return' else 'sale' end,
      'document_ref',v.ref,'posting_date',v.posting_date)),'[]') into moves from (
      select product_id,sum(q) q from (
        select product_id,qty q from voucher_lines where voucher_id=v.id and product_id is not null and not coalesce(is_referral_giveaway,false)
        union all select (x->'row'->>'product_id')::uuid,-(x->'row'->>'qty')::numeric from jsonb_array_elements(ops) x where x->>'table'='voucher_lines'
      ) d group by product_id having sum(q)<>0
    ) s join products pr on pr.id=s.product_id;
    if jsonb_array_length(moves)>0 and edit_locations<>1 then raise exception 'Original stock location could not be determined. No edit was posted.'; end if;
    if v.journal_id is not null then
      for line in select * from journal_lines where journal_id=v.journal_id loop
        perform update_account_balance(line.account_id,-coalesce(line.debit,0),-coalesce(line.credit,0));
      end loop;
      delete from journal_lines where journal_id=v.journal_id;
    end if;
    delete from voucher_lines where voucher_id=v.id;
  end if;
  -- Apply stock at database quantities under locks, including repeated products on a voucher.
  for leg in select * from jsonb_to_recordset(moves) as m(product_id uuid,location_id uuid,qty numeric,cost_amount numeric,document_type text,entry_type text,document_ref text,posting_date date)
    order by product_id,location_id loop
    if doc_ref is not null and leg.document_ref is distinct from doc_ref then raise exception 'Movement reference does not match the document'; end if;
    if leg.qty is null or leg.qty=0 or leg.cost_amount is null or leg.cost_amount<0 or nullif(btrim(leg.document_ref),'') is null or leg.posting_date is null then raise exception 'Invalid stock movement'; end if;
    if (kind in ('purchase','grn','sales_return','credit_note','internal_use_return','opening_stock','import_receive') and leg.qty<0)
      or (kind in ('purchase_return','internal_use') and leg.qty>0) then raise exception 'Invalid movement direction for %',kind; end if;
    if leg.document_type is distinct from (case kind when 'internal_use_return' then 'internal_use' when 'stock_count' then 'stock_adjustment' when 'import_receive' then 'grn' when 'cash_sale_edit' then 'cash_sale' else kind end) then raise exception 'Movement belongs to a different voucher type'; end if;
    select * into strict loc from stock_locations where id=leg.location_id and is_active;
    if actor.allowed_location_id is not null and actor.allowed_location_id<>loc.id and not(coalesce(actor.is_super_admin,false) or coalesce(cardinality(actor.permissions),0)>=40) then raise exception 'Location outside your assignment'; end if;
    select * into strict prod from products where id=leg.product_id for update;
    insert into product_locations (product_id,location_id,location_code,qty_on_hand) values(prod.id,loc.id,loc.code,0) on conflict(product_id,location_id) do nothing;
    select qty_on_hand into strict old_qty from product_locations where product_id=prod.id and location_id=loc.id for update;
    delta:=case when kind='opening_stock' then leg.qty-old_qty else leg.qty end;
    if old_qty+delta<0 then raise exception 'Insufficient stock for % at %. Available %, requested %.',prod.name,loc.code,old_qty,-delta; end if;
    if kind in ('purchase','grn','import_receive') or (kind='kit_assembly' and leg.entry_type='assembly_in' and ctx->>'mode'='assemble') then
      update products set cost_price=(greatest(prod.qty_on_hand,0)*coalesce(prod.cost_price,0)+leg.cost_amount)/(greatest(prod.qty_on_hand,0)+leg.qty) where id=prod.id;
    elsif kind='opening_stock' then update products set cost_price=leg.cost_amount/leg.qty where id=prod.id;
    end if;
    if delta<>0 then
      update product_locations set qty_on_hand=old_qty+delta,last_updated=now() where product_id=prod.id and location_id=loc.id;
      insert into item_ledger_entries(product_id,location_id,location_code,qty,cost_amount,document_type,entry_type,document_ref,posting_date)
        values(prod.id,loc.id,loc.code,delta,case when kind='opening_stock' then abs(delta)*leg.cost_amount/leg.qty else leg.cost_amount end,leg.document_type,leg.entry_type,leg.document_ref,leg.posting_date);
    end if;
  end loop;
  for op in select value from jsonb_array_elements(ops) loop
    tab:=op->>'table'; row_data:=op->'row'; rid:=(op->>'id')::uuid;
    if rid is null then
      allowed:=case tab
        when 'journals' then 'id ref posting_date description journal_type source_type source_ref branch posted_by status'
        when 'journal_lines' then 'id journal_id line_number account_id description debit credit customer_id supplier_id product_id'
        when 'vouchers' then 'id ref type posting_date description subtotal vat_amount total_amount status customer_id supplier_id journal_id payment_method due_date notes posted_by payment_terms po_reference dimension_bu dimension_ch dimension_camp expense_category tags payment_split'
        when 'voucher_lines' then 'id voucher_id line_number product_id description qty unit_cost unit_price discount_pct subtotal vat_code vat_amount total dimension_pl'
        when 'vendor_ledger_entries' then 'id supplier_id posting_date document_type document_ref description amount_tzs remaining_amount is_open due_date journal_id'
        when 'customer_ledger_entries' then 'id customer_id posting_date document_type document_ref description amount remaining_amount is_open due_date journal_id'
        when 'iu_loans' then 'id voucher_id ref product_id product_name location_id location_code unit_cost qty_issued qty_returned expense_account_id inventory_account_id status issued_by_name issued_at note'
        end;
      if tab in ('voucher_lines','iu_loans') and (row_data->>'voucher_id')::uuid is distinct from doc_id then raise exception 'Wrong voucher on posting line'; end if;
      if tab='iu_loans' and kind<>'internal_use' then raise exception 'Unexpected loan'; end if;
      if tab='vendor_ledger_entries' and kind not in ('purchase','purchase_return') then raise exception 'Unexpected supplier movement'; end if;
      if tab='customer_ledger_entries' and kind<>'credit_note' then raise exception 'Unexpected customer movement'; end if;
      if tab in ('journal_lines','vendor_ledger_entries','customer_ledger_entries') and
        not exists(select 1 from jsonb_array_elements(ops) x where x->>'table'='journals' and not(x ? 'id') and x->'row'->>'id'=row_data->>'journal_id') and
        not (kind='cash_sale_edit' and (row_data->>'journal_id')::uuid is not distinct from v.journal_id) then raise exception 'Journal must belong to this voucher'; end if;
      if tab='journal_lines' and (coalesce((row_data->>'debit')::numeric,0)<0 or coalesce((row_data->>'credit')::numeric,0)<0) then raise exception 'Invalid journal amounts'; end if;
      if tab='vouchers' and (row_data->>'type' is distinct from kind or nullif(trim(row_data->>'ref'),'') is null) then raise exception 'Invalid voucher reference or type'; end if;
      if allowed is null or exists(select 1 from jsonb_object_keys(row_data) k where not (k=any(string_to_array(allowed,' ')))) then raise exception 'Unsupported % entry fields',tab; end if;
      select string_agg(format('%I',k),',' order by k) into cols from jsonb_object_keys(row_data) k;
      execute format('insert into public.%1$I (%2$s) select %2$s from jsonb_populate_record(null::public.%1$I,$1)',tab,cols) using row_data;
      if tab='journal_lines' then
        jid:=(row_data->>'journal_id')::uuid;
        journal_ids:=array_append(journal_ids,jid);
        perform update_account_balance((row_data->>'account_id')::uuid,coalesce((row_data->>'debit')::numeric,0),coalesce((row_data->>'credit')::numeric,0));
      elsif tab='vendor_ledger_entries' and kind in ('purchase','purchase_return') then
        update suppliers set balance_tzs=coalesce(balance_tzs,0)+(row_data->>'amount_tzs')::numeric where id=(row_data->>'supplier_id')::uuid;
      end if;
    else
      allowed:=case
        when tab='vouchers' and kind='cash_sale_edit' and rid=v.id then 'subtotal total_amount payment_method payment_split status description notes'
        when tab='vouchers' and kind in ('credit_note','internal_use','sales_return','stock_adjustment','kit_assembly') then 'status posted_by posted_at updated_at journal_id description total_amount subtotal'
        when tab='journals' and kind='cash_sale_edit' and rid=v.journal_id then 'description'
        when tab='customers' and kind='cash_sale_edit' and rid=v.customer_id then 'name whatsapp context_status context_captured_at context_captured_by ttc_duration edd delivery_date edd_source edd_captured_at internal_notes'
        when tab='stock_counts' and kind='stock_count' then 'status settled_at settled_by_name'
        when tab='stock_count_lines' and kind='stock_count' then 'settled'
        when tab='iu_loans' and kind='internal_use_return' then 'qty_returned status'
        when tab='import_shipment_lines' and kind='import_receive' then 'qty_received'
        when tab='import_order_lines' and kind='import_receive' then 'qty_received landed_unit_cost_tzs'
      end;
      if allowed is null or exists(select 1 from jsonb_object_keys(row_data) k where not(k=any(string_to_array(allowed,' ')))) then raise exception 'Unsupported % update',tab; end if;
      expected:=coalesce(op->'expected','{}');
      if tab='vouchers' and kind<>'cash_sale_edit' then expected:=expected||jsonb_build_object('status','pending_approval','type',kind); end if;
      if tab='stock_count_lines' then expected:=expected||jsonb_build_object('count_id',doc_id,'settled',false); end if;
      if tab='import_order_lines' then expected:=expected||jsonb_build_object('order_id',ord.id); end if;
      if tab='import_shipment_lines' then expected:=expected||jsonb_build_object('shipment_id',sh.id); end if;
      select string_agg(format('%I=r.%I',k,k),',') into assignments from jsonb_object_keys(row_data) k;
      execute format('update public.%1$I t set %2$s from jsonb_populate_record(null::public.%1$I,$1) r where t.id=$2 and to_jsonb(t) @> $3',tab,assignments) using row_data,rid,expected;
      get diagnostics affected=row_count;
      if affected<>1 then raise exception 'The % record changed. Reopen it before posting.',tab; end if;
    end if;
  end loop;
  if gifts is not null then
    select coalesce(max(line_number),0) into next_line from voucher_lines where voucher_id=v.id;
    for op in select value from jsonb_array_elements(gifts) loop
      next_line:=next_line+1;
      insert into voucher_lines select * from jsonb_populate_record(null::voucher_lines,op||jsonb_build_object('line_number',next_line));
    end loop;
    if gift_value>0 and v.journal_id is not null then
      select id into strict gift_acct from accounts where code='5081';
      select id into strict inventory_acct from accounts where code='1110';
      select coalesce(max(line_number),0) into next_line from journal_lines where journal_id=v.journal_id;
      insert into journal_lines(journal_id,line_number,account_id,description,debit,credit) values
        (v.journal_id,next_line+1,gift_acct,'Referral giveaway',gift_value,0),(v.journal_id,next_line+2,inventory_acct,'Inventory out — giveaway',0,gift_value);
      perform update_account_balance(gift_acct,gift_value,0);
      perform update_account_balance(inventory_acct,0,gift_value);
    end if;
  end if;
  if exists(select journal_id from journal_lines where journal_id=any(journal_ids) group by journal_id having sum(coalesce(debit,0))<>sum(coalesce(credit,0))) then raise exception 'The journal does not balance'; end if;
  if kind='import_receive' then
    if exists(select 1 from import_shipment_lines where shipment_id=sh.id and qty_received>qty_shipped)
       or exists(select 1 from import_order_lines where order_id=ord.id and qty_received>qty) then raise exception 'Quantity exceeds outstanding order or shipment'; end if;
    update import_shipments set status=case when exists(select 1 from import_shipment_lines where shipment_id=sh.id and qty_received<qty_shipped) then 'in_transit' else 'received' end where id=sh.id;
    update import_shipments set actual_arrival=(ctx->>'date')::date where id=sh.id and status='received';
    update import_orders set status=case when exists(select 1 from import_order_lines where order_id=ord.id and qty_received<qty) then 'partially_received' else 'received' end,
      other_costs_absorbed_tzs=coalesce(ord.other_costs_absorbed_tzs,0)+(ctx->>'freight')::numeric,
      total_landed_tzs=coalesce((select sum(cost_amount) from item_ledger_entries where document_type='grn' and left(document_ref,length(ord.ref)+4)=ord.ref||'-RCV'),0)
      where id=ord.id;
  end if;
end $$;
revoke all on function public.post_stock_voucher(jsonb) from public,anon;
grant execute on function public.post_stock_voucher(jsonb) to authenticated;
notify pgrst,'reload schema';
