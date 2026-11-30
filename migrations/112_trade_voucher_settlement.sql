-- Staff posting uses the caller's table permissions. A request key identifies one form submission.
create function public.post_trade_voucher(p jsonb) returns jsonb
language plpgsql security invoker set search_path=public,pg_temp as $$
declare
  kind text:=p->>'kind';
  req uuid:=(p->>'request_id')::uuid;
  signature text:=md5((p-'ref')::text);
  dt date:=(p->>'date')::date;
  party uuid:=(p->>'party_id')::uuid;
  amt numeric:=(p->>'amount')::numeric;
  cash uuid:=nullif(p->>'cash_id','')::uuid;
  method text:=nullif(p->>'method','');
  extref text:=nullif(trim(p->>'payment_ref'),'');
  pending uuid:=(p->>'pending_id')::uuid;
  actor users%rowtype; prior vouchers%rowtype; sup suppliers%rowtype;
  ar uuid; ap uuid; dr uuid; cr uuid; jid uuid; vid uuid; cid uuid; sid uuid;
  title text; party_name text; prefix text; doc text; seq bigint;
  branch_code text:=coalesce(nullif(p->>'branch',''),'10');
  bill_choice text:=coalesce(nullif(p->>'bill_choice',''),'fifo');
  expense_vendor boolean:=false;
  admin_user boolean;
  notes_text text:=p->>'notes';
  row_item record; available numeric; applied numeric; rest numeric:=amt; seq_line integer:=0;
  matches jsonb:='[]'; result jsonb; settings jsonb; policy text; approval approval_requests%rowtype;
begin
  perform assert_staff_caller();
  select * into strict actor from users where is_active and (id=auth.uid() or lower(email)=lower(auth.jwt()->>'email'))
    order by (id=auth.uid()) desc limit 1;
  admin_user:=coalesce(actor.is_super_admin,false) or coalesce(cardinality(actor.permissions),0)>=40;
  if kind is null or kind not in ('cash_receipt','purchase_invoice','cash_payment') or req is null or party is null
     or dt is null or amt is null or amt<=0 or amt<>round(amt,2) or amt::text in ('NaN','Infinity') then
    raise exception 'Choose a party, posting date and a positive amount.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(req::text,0));
  select * into prior from vouchers where posting_request_id=req;
  if found then
    if prior.posting_request_hash is distinct from signature then raise exception 'This submission already posted as %.',prior.ref; end if;
    return prior.posting_result; end if;

  select value::jsonb into settings from system_settings where key='inventory_settings';
  if dt<>(now() at time zone 'Africa/Dar_es_Salaam')::date and coalesce((settings->>'lock_posting_to_today')::bool,false)
     and not (admin_user and coalesce((settings->>'backdate_super_admin_only')::bool,false)) then
    raise exception 'The posting date is locked.'; end if;
  if kind='cash_receipt' then
    cid:=party;
    select coalesce(nullif(company,''),name) into strict party_name from customers where id=cid and is_active for update;
    select id into strict ar from accounts where code='1050' and is_active;
    dr:=cash; cr:=ar; title:='Customer Receipt'; prefix:='RCP';
    if method is null or (method<>'cash' and extref is null) then raise exception 'Select a payment method and enter its reference.'; end if;
    if coalesce((p->>'override')::boolean,false) and not admin_user then raise exception 'Reference override requires a super admin.'; end if;
  else
    sid:=party;
    select * into strict sup from suppliers where id=sid and is_active for update;
    party_name:=sup.name;
    select id into strict ap from accounts where is_active and type='liability' and
      ((sup.ap_account_id is not null and id=sup.ap_account_id) or (sup.ap_account_id is null and code='2010'));
    if kind='purchase_invoice' then
      select id into strict dr from accounts where code='1121' and is_active;
      cr:=ap; title:='Purchase Invoice'; prefix:='PIP';
      if jsonb_typeof(p->'lines') is distinct from 'array' or jsonb_array_length(p->'lines')=0 then raise exception 'Add a bill line.'; end if;
      if exists(select 1 from jsonb_to_recordset(p->'lines') l(qty numeric, cost numeric, description text, product_id uuid)
        where qty is null or qty<=0 or cost is null or cost<0 or (product_id is null and nullif(trim(description),'') is null))
        or amt is distinct from (select sum(round(qty*cost,2)) from jsonb_to_recordset(p->'lines') l(qty numeric,cost numeric)) then
        raise exception 'Bill lines must add up to the total.'; end if;
    else
      dr:=ap; cr:=cash; title:='Supplier Payment'; prefix:='PAY';
      if p->>'payee_type'='vendor' and (p->>'debit_id')::uuid is distinct from ap then
        select id into strict dr from accounts where id=(p->>'debit_id')::uuid and is_active and type in ('liability','expense','cogs')
          and code not in ('2010','2011') and not exists(select 1 from suppliers where ap_account_id=accounts.id);
        expense_vendor:=true; title:='Vendor Payment';
      end if;
      if pending is null and exists(select 1 from approval_types t join approval_settings s on s.approval_type_id=t.id
        where t.code='cash_payment' and s.is_active and s.block_posting and not (coalesce(s.super_admin_bypass,false) and admin_user)
        and (s.threshold_type='any' or (s.threshold_type in ('quantity','days') and amt>s.threshold_value)
          or (s.threshold_type='amount' and case s.threshold_operator when 'gte' then amt>=s.threshold_value when 'lt' then amt<s.threshold_value
              when 'lte' then amt<=s.threshold_value when 'eq' then amt=s.threshold_value else amt>s.threshold_value end))) then
        raise exception 'Submit this supplier payment for approval.'; end if;
    end if;
  end if;
  if kind<>'purchase_invoice' then
    select balance into strict available from accounts where id=cash and is_active and
      (category='Cash & Bank' or (kind='cash_payment' and type='asset' and allow_direct_posting is not false
        and name ~* 'prepaid|deposit|advance|float|other receivable')) for update;
    if dr=cr then raise exception 'Select different posting accounts.'; end if;
    if kind='cash_payment' and available<amt then
      select negative_cash_policy into policy from posting_rules limit 1;
      if coalesce(policy,'block')='block' or (policy='permission' and not
        (admin_user or 'accounting.override_negative_cash'=any(coalesce(actor.permissions,'{}')))) then
        raise exception 'Insufficient funds in the paying account.'; end if;
    end if;
  end if;
  if pending is not null then
    select * into strict prior from vouchers where id=pending and status='pending_approval' and type='cash_payment' and kind='cash_payment' for update;
    select a.* into strict approval from approval_requests a join approval_types t on t.id=a.approval_type_id
      where a.id=req and a.reference_id=pending and a.reference_type='voucher' and a.status='approved' and t.code='cash_payment';
    if (prior.supplier_id,prior.total_amount,prior.posting_date) is distinct from (sid,amt,dt)
       or bill_choice is distinct from coalesce(approval.payload->>'billChoice','fifo')
       or cash is distinct from (approval.payload->>'cashAccountId')::uuid
       or dr is distinct from (approval.payload->'lines'->0->>'accountId')::uuid then raise exception 'Payment differs from its approval.'; end if;
    doc:=prior.ref;
  else
    prefix:=prefix||'-10-';
    perform pg_advisory_xact_lock(hashtext('voucher-ref:'||prefix));
    select coalesce(max(n),0)+1 into seq from (
      select substring(ref from length(prefix)+1)::bigint n from vouchers where ref ~ ('^'||prefix||'[0-9]{1,15}$')
      union all select substring(source_ref from length(prefix)+1)::bigint from journals where source_ref ~ ('^'||prefix||'[0-9]{1,15}$')
    ) existing;
    doc:=prefix||lpad(seq::text,greatest(4,length(seq::text)),'0');
  end if;
  if coalesce((p->>'override')::boolean,false) then
    if kind<>'cash_receipt' or not admin_user or extref is null or nullif(trim(p->'override_audit'->>'reason'),'') is null then
      raise exception 'An audited reference override is required.'; end if;
    insert into ref_guard_overrides(voucher_ref,payment_ref,deposit_account_id,matched_voucher_ref,matched_payment_ref,reason,overridden_by)
      values(doc,extref,cash,p->'override_audit'->>'matched_ref',p->'override_audit'->>'matched_payment_ref',p->'override_audit'->>'reason',actor.full_name);
  end if;
  title:=title||' — '||party_name;
  insert into journals(ref,posting_date,description,journal_type,source_type,source_ref,posted_by,status,branch)
    values('JV-'||doc,dt,title,kind,kind,doc,actor.full_name,'posted',branch_code) returning id into jid;
  insert into journal_lines(journal_id,line_number,account_id,description,debit,credit,customer_id,supplier_id)
    values(jid,1,dr,title,amt,0,cid,sid),(jid,2,cr,title,0,amt,cid,sid);
  perform update_account_balance(dr,amt,0);
  perform update_account_balance(cr,0,amt);
  if pending is null then
    insert into vouchers(ref,type,posting_date,due_date,description,total_amount,status,journal_id,branch,posted_by,customer_id,supplier_id,
      payment_method,payment_ref,deposit_account_id,ref_guard_override,notes,po_reference)
      values(doc,kind,dt,nullif(p->>'due_date','')::date,title,amt,'posted',jid,branch_code,actor.full_name,cid,sid,
        method,extref,case when cid is not null then cash end,coalesce((p->>'override')::bool,false),notes_text,p->>'po_ref') returning id into vid;
  else
    update vouchers set status='posted',journal_id=jid,posted_at=now(),posted_by=actor.full_name where id=pending returning id into strict vid;
  end if;
  if kind='cash_receipt' then
    if jsonb_typeof(p->'allocations') is distinct from 'array' then raise exception 'Invalid invoice selection.'; end if;
    for row_item in select * from jsonb_to_recordset(p->'allocations') l(id uuid,amount numeric) order by id loop
      applied:=row_item.amount;
      if applied is null or applied<=0 or applied>rest or applied<>round(applied,2) then raise exception 'Invalid receipt allocation.'; end if;
      update customer_ledger_entries set remaining_amount=remaining_amount-applied,is_open=remaining_amount>applied,
        closed_at=case when remaining_amount=applied then now() end
        where id=row_item.id and customer_id=cid and document_type='invoice' and posting_date<=dt and is_open and remaining_amount>=applied;
      if not found then raise exception 'An invoice changed or is ineligible. Refresh its balance and retry.'; end if;
      rest:=rest-applied;
    end loop;
    if rest>0 and exists(select 1 from customer_ledger_entries where customer_id=cid and document_type='invoice' and is_open and remaining_amount>0 and posting_date<=dt) then
      raise exception 'Allocate this receipt to the outstanding invoices first.'; end if;
    matches:=p->'allocations';
    insert into customer_ledger_entries(customer_id,posting_date,document_type,document_ref,description,amount,remaining_amount,is_open,journal_id)
      values(cid,dt,'receipt',doc,concat_ws(' · ',coalesce(nullif(notes_text,''),title),extref),-amt,-rest,rest>0,jid);
  elsif kind='purchase_invoice' then
    for row_item in select * from jsonb_to_recordset(p->'lines') l(product_id uuid,description text,qty numeric,cost numeric) loop
      seq_line:=seq_line+1;
      insert into voucher_lines(voucher_id,line_number,product_id,description,qty,unit_cost,subtotal,total)
        values(vid,seq_line,row_item.product_id,row_item.description,row_item.qty,row_item.cost,round(row_item.qty*row_item.cost,2),round(row_item.qty*row_item.cost,2));
    end loop;
    insert into vendor_ledger_entries(supplier_id,posting_date,due_date,document_type,document_ref,description,amount_tzs,remaining_amount,is_open,journal_id)
      values(sid,dt,nullif(p->>'due_date','')::date,'invoice',doc,title,amt,amt,true,jid);
    update suppliers set balance_tzs=coalesce(balance_tzs,0)+amt where id=sid;
  elsif expense_vendor then
    -- A directly expensed vendor payment is fully paid and creates no open payable.
    insert into vendor_ledger_entries(supplier_id,posting_date,document_type,document_ref,description,amount_tzs,remaining_amount,is_open,journal_id)
      values(sid,dt,'cash_purchase',doc,concat_ws(' · ',title,'Paid TZS '||amt,notes_text),0,0,false,jid);
    rest:=0;
  else
    -- Only settle bills dated on or before the payment. Leave any excess available on account.
    if bill_choice='fifo' and exists(select 1 from vendor_ledger_entries where supplier_id=sid
        group by supplier_id having abs(sum(amount_tzs)-sum(case when is_open then remaining_amount else 0 end))>0.01)
        and exists(select 1 from vendor_ledger_entries where supplier_id=sid and document_type='invoice' and is_open and remaining_amount>0 and posting_date<=dt) then
      raise exception 'Open bills differ from this supplier statement. Select a specific bill or leave the payment on account.'; end if;
    if bill_choice not in ('credit','fifo') and not exists(select 1 from vendor_ledger_entries where supplier_id=sid
        and id::text=bill_choice and document_type='invoice' and is_open and remaining_amount>0 and posting_date<=dt) then
      raise exception 'The selected bill has changed. Refresh before posting.'; end if;
    for row_item in select id,remaining_amount from vendor_ledger_entries where supplier_id=sid and document_type='invoice'
      and is_open and remaining_amount>0 and posting_date<=dt and (bill_choice='fifo' or id::text=bill_choice)
      order by posting_date,entry_number,id for update loop
      exit when rest=0;
      applied:=least(rest,row_item.remaining_amount);
      update vendor_ledger_entries set remaining_amount=remaining_amount-applied,is_open=remaining_amount>applied,
        closed_at=case when remaining_amount=applied then now() end where id=row_item.id;
      matches:=matches||jsonb_build_array(jsonb_build_object('id',row_item.id,'amount',applied));
      rest:=rest-applied;
    end loop;
    insert into vendor_ledger_entries(supplier_id,posting_date,document_type,document_ref,description,amount_tzs,remaining_amount,is_open,journal_id)
      values(sid,dt,'payment',doc,title,-amt,-rest,rest>0,jid);
    update suppliers set balance_tzs=coalesce(balance_tzs,0)-amt where id=sid;
  end if;
  result:=jsonb_build_object('ref',doc,'id',vid,'allocations',matches,'remaining',rest);
  update vouchers set posting_request_id=req,posting_request_hash=signature,posting_result=result where id=vid;
  return result;
end $$;
revoke all on function public.post_trade_voucher(jsonb) from public,anon;
grant execute on function public.post_trade_voucher(jsonb) to authenticated;

-- Reconcile signed statement balances separately from outstanding matching work.
create view public.trade_balance_discrepancies with (security_invoker=true) as
with totals as (
  select 'AR' side, customer_id party_id, sum(amount) statement_balance,
    sum(case when is_open then remaining_amount else 0 end) open_balance
  from public.customer_ledger_entries group by customer_id
  union all
  select 'AP', supplier_id, sum(amount_tzs), sum(case when is_open then remaining_amount else 0 end)
  from public.vendor_ledger_entries group by supplier_id
), parties as (
  select 'AR' side,id,coalesce(nullif(company,''),name) party_name,balance stored_balance from public.customers
  union all select 'AP',id,name,balance_tzs from public.suppliers
)
select p.side,p.id party_id,p.party_name,coalesce(p.stored_balance,0) stored_balance,
  coalesce(t.statement_balance,0) statement_balance,coalesce(t.open_balance,0) open_balance
from parties p left join totals t on (p.side,p.id)=(t.side,t.party_id)
where public.is_staff() and (coalesce(p.stored_balance,0)<>coalesce(t.statement_balance,0)
  or coalesce(t.statement_balance,0)<>coalesce(t.open_balance,0));
revoke all on public.trade_balance_discrepancies from public,anon;
grant select on public.trade_balance_discrepancies to authenticated;

-- Rebuild only derived header balances, using the same rule as the live customer ledger trigger.
do $sync$
declare cust uuid;
begin
  for cust in select c.id from public.customers c left join (
      select customer_id,sum(amount) total from public.customer_ledger_entries group by customer_id
    ) e on e.customer_id=c.id where coalesce(c.balance,0)<>coalesce(e.total,0) order by c.id for update of c
  loop perform public.recompute_customer_balance(cust); end loop;
end $sync$;

-- Once a bill arrives, staff can apply an existing on-account credit without moving cash again.
create table public.trade_credit_applications (
  id uuid primary key,
  side text not null check(side in ('AR','AP')),
  party_id uuid not null, credit_id uuid not null, invoice_id uuid not null,
  amount numeric(18,2) not null check(amount>0), applied_by uuid not null, created_at timestamptz not null default now()
);
alter table public.trade_credit_applications enable row level security;
revoke all on public.trade_credit_applications from public,anon,authenticated;
grant select,insert on public.trade_credit_applications to authenticated;
create policy trade_application_read on public.trade_credit_applications for select to authenticated using(public.is_staff());
create policy trade_application_insert on public.trade_credit_applications for insert to authenticated with check(public.is_staff() and applied_by=auth.uid());

create function public.apply_trade_credit(p_side text,p_party uuid,p_credit uuid,p_invoice uuid,p_amount numeric,p_request uuid)
returns void language plpgsql security invoker set search_path=public,pg_temp as $$
declare prior trade_credit_applications%rowtype;
begin
  perform assert_staff_caller();
  if p_side is null or p_side not in ('AR','AP') or p_amount is null or p_amount<=0 or p_amount<>round(p_amount,2)
     or p_credit=p_invoice or p_request is null then raise exception 'Invalid credit allocation.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_request::text,0));
  select * into prior from trade_credit_applications where id=p_request;
  if found then
    if (prior.side,prior.party_id,prior.credit_id,prior.invoice_id,prior.amount) is distinct from
      (p_side,p_party,p_credit,p_invoice,p_amount) then raise exception 'This request was already applied.'; end if;
    return;
  end if;
  if p_side='AR' then
    perform 1 from customers where id=p_party for update;
    update customer_ledger_entries set remaining_amount=remaining_amount+p_amount,is_open=remaining_amount < -p_amount,
      closed_at=case when remaining_amount=-p_amount then now() end
      where id=p_credit and customer_id=p_party and is_open and remaining_amount<=-p_amount and amount<0;
    if not found then raise exception 'Customer credit changed. Refresh the report.'; end if;
    update customer_ledger_entries set remaining_amount=remaining_amount-p_amount,is_open=remaining_amount>p_amount,
      closed_at=case when remaining_amount=p_amount then now() end
      where id=p_invoice and customer_id=p_party and document_type='invoice' and is_open and remaining_amount>=p_amount;
  else
    perform 1 from suppliers where id=p_party for update;
    update vendor_ledger_entries set remaining_amount=remaining_amount+p_amount,is_open=remaining_amount < -p_amount,
      closed_at=case when remaining_amount=-p_amount then now() end
      where id=p_credit and supplier_id=p_party and is_open and remaining_amount<=-p_amount and amount_tzs<0;
    if not found then raise exception 'Supplier credit changed. Refresh the report.'; end if;
    update vendor_ledger_entries set remaining_amount=remaining_amount-p_amount,is_open=remaining_amount>p_amount,
      closed_at=case when remaining_amount=p_amount then now() end
      where id=p_invoice and supplier_id=p_party and document_type='invoice' and is_open and remaining_amount>=p_amount;
  end if;
  if not found then raise exception 'Invoice balance changed. Refresh the report.'; end if;
  insert into trade_credit_applications(id,side,party_id,credit_id,invoice_id,amount,applied_by)
    values(p_request,p_side,p_party,p_credit,p_invoice,p_amount,auth.uid());
end $$;
revoke all on function public.apply_trade_credit(text,uuid,uuid,uuid,numeric,uuid) from public,anon;
grant execute on function public.apply_trade_credit(text,uuid,uuid,uuid,numeric,uuid) to authenticated;
notify pgrst,'reload schema';
