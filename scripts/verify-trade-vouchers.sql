-- Run as database owner. All fixtures and postings are rolled back.
begin;
set local lock_timeout='4s';
select set_config('request.jwt.claims',jsonb_build_object('sub',gen_random_uuid(),'role','authenticated','email','trade-qa@example.invalid')::text,true);
insert into users(id,email,full_name,is_active,permissions)
values(auth.uid(),'trade-qa@example.invalid','Trade voucher rollback test',true,array['accounting.create','accounting.receipt','reports.view']);
set local role authenticated;
do $test$
declare
  product uuid; grn uuid:=gen_random_uuid(); sid uuid:=gen_random_uuid(); cid uuid:=gen_random_uuid(); cash uuid; ap uuid; ar uuid;
  inv uuid; credit uuid; key uuid; bs numeric; initial_cash numeric; got numeric;
  req jsonb; bill jsonb; r jsonb; payment jsonb; receipt jsonb; gl numeric; n integer;
  dt date:=(now() at time zone 'Africa/Dar_es_Salaam')::date; blank uuid:=gen_random_uuid();
  appr uuid:=gen_random_uuid(); pv uuid:=gen_random_uuid();
begin
  select id,balance into strict cash,initial_cash from accounts where category='Cash & Bank' and balance>2000 and is_active order by balance desc limit 1;
  select id,balance into strict ap,bs from accounts where code='2011';
  select id into strict ar from accounts where code='1050';
  insert into suppliers(id,code,name,ap_account_id,balance_tzs) values(sid,'QA-'||left(sid::text,8),'Trade QA supplier',ap,0);
  insert into customers(id,name,is_active,balance,customer_type) values(cid,'Trade QA customer',true,0,'wholesale');
  select id into strict product from products where sku='SUP-001';
  insert into vouchers(id,ref,type,posting_date,description,status,supplier_id,total_amount) values(grn,'GRN-QA','grn',dt,'QA goods received','posted',sid,200);
  insert into voucher_lines(voucher_id,line_number,product_id,qty,unit_cost,total) values(grn,1,product,4,50,200);
  bill:=jsonb_build_object('kind','purchase_invoice','request_id',gen_random_uuid(),'supplier_ref','Q-1','grn_ref','GRN-QA','party_id',sid,'date',dt,'amount',100,
    'lines',jsonb_build_array(jsonb_build_object('description','QA Folic Acid','product_id',product,'qty',2,'cost',50)));
  r:=post_trade_voucher(bill);
  if r<>post_trade_voucher(bill) then raise exception 'Bill replay failed'; end if;
  select id into strict inv from vendor_ledger_entries where supplier_id=sid and document_ref=r->>'ref' and remaining_amount=100;
  if not exists(select 1 from voucher_lines where voucher_id=(r->>'id')::uuid and qty=2 and total=100)
    or (select balance from accounts where id=ap)<>bs-100 then raise exception 'Bill posting mismatch'; end if;
  payment:=jsonb_build_object('kind','cash_payment','party_id',sid,'date',dt,'cash_id',cash,'method','cash','branch','DSM HQ');
  req:=payment||jsonb_build_object('request_id',gen_random_uuid(),'amount',35,'bill_choice',inv);
  r:=post_trade_voucher(req);
  if r<>post_trade_voucher(req) or (select remaining_amount from vendor_ledger_entries where id=inv)<>65 then raise exception 'Partial AP payment or retry failed'; end if;
  r:=post_trade_voucher(payment||jsonb_build_object('request_id',gen_random_uuid(),'amount',85));
  select id into strict credit from vendor_ledger_entries where supplier_id=sid and document_ref=r->>'ref' and is_open and remaining_amount=-20;
  if (select is_open from vendor_ledger_entries where id=inv) or (select balance_tzs from suppliers where id=sid)<>-20
      or (select balance from accounts where id=ap)<>bs+20 then raise exception 'AP overpayment mismatch'; end if;
  begin
    perform post_trade_voucher(bill||jsonb_build_object('request_id',gen_random_uuid(),'supplier_ref',' q-1 '));
    raise exception 'Accepted duplicate bill';
  exception when others then if sqlerrm not like 'Supplier invoice %already been posted%' then raise; end if; end;
  begin
    perform post_trade_voucher(bill||jsonb_build_object('request_id',gen_random_uuid(),'supplier_ref','Q-2','grn_ref','missing'));
    raise exception 'Accepted unknown GRN';
  exception when others then if sqlerrm not like 'No eligible posted GRN%' then raise; end if; end;
  r:=post_trade_voucher(bill||jsonb_build_object('request_id',gen_random_uuid(),'supplier_ref','Q-2'));
  select id into strict inv from vendor_ledger_entries where supplier_id=sid and document_ref=r->>'ref';
  key:=gen_random_uuid();
  perform apply_trade_credit('AP',sid,credit,inv,20,key);
  perform apply_trade_credit('AP',sid,credit,inv,20,key);
  if (select remaining_amount from vendor_ledger_entries where id=inv)<>80 or (select is_open from vendor_ledger_entries where id=credit)
     or (select balance_tzs from suppliers where id=sid)<>80 then raise exception 'Applying supplier credit changed the balance'; end if;
  -- Approval executor must settle exactly the approved bill and preserve the same voucher.
  insert into vouchers(id,ref,type,posting_date,description,total_amount,status,branch,supplier_id,payment_method)
    values(pv,'PAY-QA-'||left(pv::text,8),'cash_payment',dt,'Approved QA',10,'pending_approval','DSM HQ',sid,'cash');
  insert into approval_requests(id,approval_type_id,reference_id,reference_type,reference_number,request_summary,requested_by,expires_at,status,payload)
    select appr,id,pv,'voucher','PAY-QA','QA',auth.uid(),now()+interval '1 day','approved',
      jsonb_build_object('cashAccountId',cash,'lines',jsonb_build_array(jsonb_build_object('accountId',ap)),'billChoice',inv) from approval_types where code='cash_payment';
  req:=payment||jsonb_build_object('pending_id',pv,'request_id',appr,'amount',10,'bill_choice',inv);
  r:=post_trade_voucher(req);
  if r<>post_trade_voucher(req) or (r->>'id')::uuid<>pv or (select remaining_amount from vendor_ledger_entries where id=inv)<>70 then raise exception 'Approved payment failed'; end if;

  r:=post_trade_voucher(jsonb_build_object('kind','debit_note','request_id',gen_random_uuid(),'party_id',cid,'date',dt,'amount',80));
  select id into strict inv from customer_ledger_entries where document_ref=r->>'ref' and customer_id=cid and document_type='debit_note';
  receipt:=jsonb_build_object('kind','cash_receipt','date',dt,'party_id',cid,'cash_id',cash,'method','cash');
  req:=receipt||jsonb_build_object('request_id',gen_random_uuid(),'amount',30,'allocations',jsonb_build_array(jsonb_build_object('id',inv,'amount',30)));
  r:=post_trade_voucher(req);
  if r<>post_trade_voucher(req) or (select remaining_amount from customer_ledger_entries where id=inv)<>50
    or (select balance from customers where id=cid)<>50 then raise exception 'Partial AR receipt or retry failed'; end if;
  select sum(l.debit-l.credit) into strict gl from journal_lines l join vouchers v on v.journal_id=l.journal_id where v.id=(r->>'id')::uuid and l.account_id=ar;
  if gl is distinct from -30::numeric then raise exception 'Receipt control account mismatch'; end if;
  -- Force a late allocation failure after the journal and voucher were written.
  key:=gen_random_uuid();
  select count(*) into n from journals;
  begin
    perform post_trade_voucher(receipt||jsonb_build_object('request_id',key,'amount',60,'allocations',jsonb_build_array(jsonb_build_object('id',inv,'amount',60))));
    raise exception 'Accepted stale AR amount';
  exception when others then if sqlerrm not like 'An invoice changed%' then raise; end if; end;
  if exists(select 1 from vouchers where posting_request_id=key) or (select count(*) from journals)<>n or (select remaining_amount from customer_ledger_entries where id=inv)<>50 then raise exception 'Failed receipt left posting effects'; end if;
  r:=post_trade_voucher(receipt||jsonb_build_object('request_id',gen_random_uuid(),'amount',65,'allocations',jsonb_build_array(jsonb_build_object('id',inv,'amount',50))));
  select id into strict credit from customer_ledger_entries where customer_id=cid and document_ref=r->>'ref' and remaining_amount=-15 and is_open;
  if (select is_open from customer_ledger_entries where id=inv) or (select balance from customers where id=cid)<>-15 then raise exception 'AR overpayment failed'; end if;
  insert into customer_ledger_entries(customer_id,posting_date,document_ref,document_type,amount,remaining_amount,is_open)
    values(cid,dt,'QA-TRADE-AR-2','invoice',15,15,true) returning id into inv;
  perform apply_trade_credit('AR',cid,credit,inv,15,gen_random_uuid());
  if exists(select 1 from customer_ledger_entries where customer_id=cid and is_open) then raise exception 'AR credit application failed'; end if;

  key:=gen_random_uuid();
  select count(*) into n from journals;
  begin
    perform post_trade_voucher(bill||jsonb_build_object('request_id',key,'supplier_ref','Q-3','lines',jsonb_build_array(jsonb_build_object('qty',1,'cost',100,'product_id',blank))));
    raise exception 'Accepted missing product';
  exception when others then if sqlerrm not like 'Bill items, quantities or values exceed%' then raise; end if; end;
  if exists(select 1 from vouchers where posting_request_id=key) or (select count(*) from journals)<>n or (select balance_tzs from suppliers where id=sid)<>70 then raise exception 'Failed bill left posting effects'; end if;
  -- A direct vendor expense must stay off AP but remain visible on the vendor statement.
  select id into strict blank from accounts where type='expense' and is_active order by code limit 1;
  r:=post_trade_voucher(payment||jsonb_build_object('request_id',gen_random_uuid(),'amount',5,'payee_type','vendor','debit_id',blank));
  if not exists(select 1 from vendor_ledger_entries where document_ref=r->>'ref' and supplier_id=sid and amount_tzs=0 and not is_open)
    or (select balance_tzs from suppliers where id=sid)<>70 then raise exception 'Vendor expense changed AP'; end if;

  -- Simulate an older unmatched payment. FIFO must require an explicit choice and roll back cleanly.
  insert into vendor_ledger_entries(supplier_id,posting_date,document_type,document_ref,amount_tzs,remaining_amount,is_open)
    values(sid,dt,'payment','QA-unmatched',-10,0,false);
  update suppliers set balance_tzs=balance_tzs-10 where id=sid;
  key:=gen_random_uuid();
  begin
    perform post_trade_voucher(payment||jsonb_build_object('request_id',key,'amount',5));
    raise exception 'Accepted ambiguous FIFO';
  exception when others then if sqlerrm not like 'Open bills differ%' then raise; end if; end;
  if exists(select 1 from vouchers where posting_request_id=key) then raise exception 'Failed FIFO left a voucher'; end if;
  r:=post_trade_voucher(payment||jsonb_build_object('request_id',key,'amount',5,'bill_choice','credit'));
  if (r->>'remaining')::numeric<>5 then raise exception 'On-account payment was allocated'; end if;
  if not exists(select 1 from trade_balance_discrepancies where side='AP' and party_id=sid and open_balance-statement_balance=10) then
    raise exception 'Historical difference was concealed'; end if;
  if exists(select 1 from trade_balance_discrepancies where party_id=cid) then raise exception 'Test statements do not reconcile'; end if;
end $test$;
rollback;
