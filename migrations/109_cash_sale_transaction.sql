-- One till submission, one transaction. Errors propagate back to the cashier.
create function public.post_cash_sale(p jsonb) returns jsonb
language plpgsql security invoker set search_path=public as $$
declare
  req uuid := (p->>'request_id')::uuid;
  fingerprint text := md5((p-'request_id')::text);
  prior vouchers%rowtype;
  sale_id uuid; journal uuid; sale_ref text; seq bigint;
  customer uuid := (p->>'customer_id')::uuid;
  cust_name text := nullif(trim(p->>'customer_name'),'');
  phone_number text := nullif(p->>'phone','');
  new_code text; ctx jsonb := p->'context';
  pod boolean := coalesce((p->>'pod')::boolean,false);
  sale_date date := (p->>'date')::date;
  subtotal numeric := (p->>'subtotal')::numeric;
  total numeric := (p->>'total')::numeric;
  fee numeric := coalesce((p->>'delivery_fee')::numeric,0);
  discount numeric := coalesce((p->>'discount')::numeric,0);
  actor users%rowtype; loc stock_locations%rowtype; item record; pay record;
  entries jsonb := p->'lines'; payments jsonb := p->'payments';
  sold_cost numeric := 0; gift_cost numeric := 0;
  line_no integer := 0; gl_no integer := 0; gl record; result jsonb;
begin
  perform assert_staff_caller();
  if req is null or cust_name is null or sale_date is null or p->>'salesperson_id' is null then
    raise exception 'A customer, salesperson, date and submission ID are required.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('cash-sale:'||req,0));
  select * into prior from vouchers where type='cash_sale' and posting_request_id=req;
  if found then
    if prior.posting_request_hash<>fingerprint then raise exception 'This sale already posted as %. Start a new sale.', prior.ref; end if;
    return prior.posting_result || jsonb_build_object('replayed',true);
  end if;

  select * into strict loc from stock_locations where code=p->>'location_code' and is_active;
  select * into strict actor from users u where u.is_active and
    (u.id=auth.uid() or lower(u.email)=lower(auth.jwt()->>'email')) order by (u.id=auth.uid()) desc limit 1;
  if actor.allowed_location_id is not null and actor.allowed_location_id<>loc.id and
     not (coalesce(actor.is_super_admin,false) or coalesce(cardinality(actor.permissions),0)>=40) then
    raise exception 'This location is outside your stock assignment.';
  end if;
  if jsonb_typeof(entries) is distinct from 'array' or jsonb_array_length(entries)=0 then raise exception 'Add at least one product.'; end if;
  if exists(select 1 from jsonb_to_recordset(entries) l(product_id uuid,qty numeric,price numeric,amount numeric)
    where product_id is null or qty is null or qty<=0 or amount is null or amount<0 or price is null or price<0) then
    raise exception 'Invalid product, quantity or price.';
  end if;
  if subtotal is null or total is null or total<0 or fee<0 or discount<0 or
     subtotal<>(select sum((l->>'amount')::numeric) from jsonb_array_elements(entries) l) or
     total<>subtotal+fee-discount then raise exception 'Sale totals changed. Review the lines and payment.'; end if;
  if not pod and (coalesce((select sum((x->>'amount')::numeric) from jsonb_array_elements(payments) x),0)<>total
    or exists(select 1 from jsonb_to_recordset(payments) r(account_id uuid,amount numeric) where account_id is null or amount is null or amount<=0)) then
    raise exception 'Payment accounts and amounts must cover the sale.';
  end if;

  -- Existing contacts are identified by the selected customer ID. Distinct phone formats
  -- may belong to different test accounts. Preserve the selected customer's segment.
  if customer is null then
    perform pg_advisory_xact_lock(hashtextextended('cash-contact-number',0));
    select id into customer from customers where whatsapp=phone_number for update;
    if customer is null then
      select 'CONT-'||(greatest(10000,coalesce(max(substring(code from 6)::bigint),0))+1)
        into new_code from customers where code ~ '^CONT-[0-9]+$';
      insert into customers(code,name,whatsapp,customer_type,segment) values(new_code,cust_name,phone_number,'cash','retail') returning id into customer;
    end if;
  end if;
  if exists(select 1 from customers where id=customer and code='WALKIN') then ctx:='{}'::jsonb; end if;
  update customers set
    crown_points=coalesce(crown_points,0)+case when code='WALKIN' then 0 else coalesce((p->>'points')::int,0) end,
    last_purchase_date=sale_date,last_purchase_amount=subtotal,
    no_contact=case when code is distinct from 'WALKIN' and (p->>'no_contact')::boolean then true else no_contact end,
    context_status=coalesce(ctx->>'context_status',context_status),
    context_captured_at=case when ctx?'context_status' then now() else context_captured_at end,
    context_captured_by=coalesce((ctx->>'context_captured_by')::uuid,context_captured_by),
    ttc_duration=case when ctx?'ttc_duration' then ctx->>'ttc_duration' else ttc_duration end,
    edd=case when ctx?'edd' then (ctx->>'edd')::date else edd end,
    edd_source=coalesce(ctx->>'edd_source',edd_source),
    edd_captured_at=case when ctx?'edd_source' then now() else edd_captured_at end,
    delivery_date=case when ctx?'delivery_date' then (ctx->>'delivery_date')::date else delivery_date end,
    internal_notes=coalesce(ctx->>'internal_notes',internal_notes)
    where id=customer;
  if not found then raise exception 'Customer unavailable.'; end if;

  -- Lock in product order across tills and voucher types. Include free items in demand.
  perform 1 from products where id in(select (x->>'product_id')::uuid from jsonb_array_elements(entries) x) order by id for update;
  for item in select product_id,sum(qty) needed from jsonb_to_recordset(entries) l(product_id uuid,qty numeric) group by 1 order by 1 loop
    update product_locations set qty_on_hand=qty_on_hand-item.needed,last_updated=now()
      where product_id=item.product_id and location_id=loc.id and qty_on_hand>=item.needed;
    if not found then raise exception 'Insufficient combined stock at % for product % (need %).',loc.code,item.product_id,item.needed; end if;
  end loop;

  perform pg_advisory_xact_lock(hashtextextended('cash-sale-reference',0));
  select coalesce(max(n),0)+1 into seq from (
    select substring(ref from 7)::bigint n from vouchers where ref ~ '^CS-10-[0-9]+$'
    union all select substring(source_ref from 7)::bigint from journals where source_ref ~ '^CS-10-[0-9]+$'
  ) refs;
  sale_ref:='CS-10-'||lpad(seq::text,greatest(4,length(seq::text)),'0');
  insert into journals(ref,posting_date,description,journal_type,source_type,source_ref,posted_by,status)
    values('JV-'||sale_ref,sale_date,'Cash Sale — '||cust_name||' — '||sale_ref,'cash_sale','cash_sale',sale_ref,actor.full_name,'posted') returning id into journal;
  insert into vouchers(ref,type,posting_date,salesperson_id,description,subtotal,total_amount,status,branch,customer_id,journal_id,
    deposit_account_id,payment_ref,ref_guard_override,rider_id,rider_name,delivery_fee,delivery_destination,upcountry_bus,
    payment_method,payment_split,notes,posted_by,posting_request_id,posting_request_hash)
  values(sale_ref,'cash_sale',sale_date,(p->>'salesperson_id')::uuid,'Cash Sale — '||cust_name,subtotal,total,
    case when pod then 'draft' else 'posted' end,'DSM HQ',customer,journal,(p->>'deposit_account_id')::uuid,
    nullif(p->>'payment_ref',''),coalesce((p->>'ref_override')::boolean,false),(p->>'rider_id')::uuid,p->>'rider_name',fee,
    p->>'destination',p->>'bus',p->>'payment_label',p->'payment_split',p->>'notes',actor.full_name,req,fingerprint)
    returning id into sale_id;

  for item in select l.*,pr.cost_price cost,pr.name from jsonb_array_elements(entries) with ordinality
    as x(l,ord) cross join lateral jsonb_to_record(x.l) l(product_id uuid,qty numeric,price numeric,amount numeric,gift boolean)
    join products pr on pr.id=l.product_id order by x.ord loop
    line_no:=line_no+1;
    insert into voucher_lines(voucher_id,line_number,product_id,description,qty,unit_cost,unit_price,subtotal,total,is_referral_giveaway)
      values(sale_id,line_no,item.product_id,case when item.gift then '[FREE] ' else '' end||item.name,item.qty,item.cost,item.price,item.qty*item.price,item.amount,coalesce(item.gift,false));
    insert into item_ledger_entries(product_id,entry_type,document_type,document_ref,posting_date,qty,cost_amount,location_id,location_code)
      values(item.product_id,'sale','cash_sale',sale_ref,sale_date,-item.qty,abs(item.qty*coalesce(item.cost,0)),loc.id,loc.code);
    if item.gift then gift_cost:=gift_cost+item.qty*coalesce(item.cost,0); else sold_cost:=sold_cost+item.qty*coalesce(item.cost,0); end if;
  end loop;
  if line_no<>jsonb_array_length(entries) then raise exception 'A product is unavailable.'; end if;

  if not pod then
    for pay in select * from jsonb_to_recordset(payments) r(account_id uuid,amount numeric,label text) loop
      gl_no:=gl_no+1;
      insert into journal_lines(journal_id,line_number,account_id,description,debit,credit)
        values(journal,gl_no,pay.account_id,pay.label||' — '||cust_name||' — '||sale_ref,pay.amount,0);
    end loop;
  end if;
  for gl in select a.id,g.* from (values
    ('1050','POD',case when pod then total else 0 end,0),
    ('4010','Sales',0,subtotal),('5010','COGS',sold_cost,0),('1110','Inventory out',0,sold_cost+gift_cost),
    ('2085','Delivery float',0,fee),('4040','Referral discount',discount,0),('5081','Referral giveaway',gift_cost,0)
  ) g(code,label,dr,cr) left join accounts a on a.code=g.code where g.dr<>0 or g.cr<>0 loop
    if gl.id is null and (gl.code<>'2085' or p->>'delivery_account_id' is null) then raise exception 'Required GL account % missing.',gl.code; end if;
    gl_no:=gl_no+1;
    insert into journal_lines(journal_id,line_number,account_id,description,debit,credit)
      values(journal,gl_no,coalesce(gl.id,(p->>'delivery_account_id')::uuid),gl.label||' — '||sale_ref,gl.dr,gl.cr);
  end loop;
  if exists(select 1 from journal_lines where journal_id=journal having sum(debit)<>sum(credit)) then raise exception 'The sale journal does not balance.'; end if;
  perform update_account_balance(l.account_id,l.debit,l.credit) from journal_lines l where l.journal_id=journal order by l.account_id;
  if pod then
    insert into customer_ledger_entries(customer_id,posting_date,document_type,document_ref,description,amount,remaining_amount,is_open,journal_id)
    values(customer,sale_date,'invoice',sale_ref,'POD — '||cust_name,total,total,true,journal);
  end if;
  if p->>'referral_code' is not null then
    if record_referral_use(p->>'referral_code',customer,sale_id,case when gift_cost>0 then gift_cost else discount end,p->>'referral_shape') is null then
      raise exception 'The referral is no longer available. Review the sale.';
    end if;
  end if;
  if p->>'bundle_id' is not null then
    insert into bundle_sales(bundle_id,voucher_id,voucher_ref,customer_id,customer_name,bundle_price,individual_total,savings,sold_by,posting_date)
    select id,sale_id,sale_ref,customer,cust_name,bundle_price,individual_total,individual_total-bundle_price,actor.full_name,sale_date from bundles where id=(p->>'bundle_id')::uuid;
  end if;
  result:=jsonb_build_object('ref',sale_ref,'voucher_id',sale_id,'customer_id',customer);
  update vouchers set posting_result=result where id=sale_id;
  return result;
end $$;
revoke all on function public.post_cash_sale(jsonb) from public,anon;
grant execute on function public.post_cash_sale(jsonb) to authenticated;
