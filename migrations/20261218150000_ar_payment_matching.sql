-- Payment matching (18 Dec 2026).
--
-- "Matching" is which invoices each payment or credit note has been used on.
-- It never changes what a customer owes (the balance is the sum of amounts);
-- it only decides which invoices count as paid, unpaid or past due.
--
-- 1. A new invoice uses any unused credit or overpayment the customer has,
--    oldest first (trigger). Credit notes were already matched on posting.
-- 2. Staff with the receipts permission can undo a match (ar_unmatch), match an
--    unused payment to the correct invoice (ar_match), or rebuild one customer's
--    matching oldest first (ar_rebuild_matching). ar_matching reads the picture.
-- 3. Receipts, and money paid at the time of invoicing, now leave a record of
--    the invoices they paid in trade_credit_applications, so they can be
--    adjusted later. Receipts since the December rebuild are brought in from
--    the choices stored on their vouchers. Older receipts kept no record;
--    Rebuild matching is the way to make those adjustable.
-- An undone match is kept (reversed_at / reversed_by), never deleted.

alter table public.trade_credit_applications
  add column if not exists reversed_at timestamptz,
  add column if not exists reversed_by uuid,
  add column if not exists source text not null default 'manual';
create index if not exists trade_credit_applications_party_live_idx on public.trade_credit_applications (party_id) where reversed_at is null;

CREATE OR REPLACE FUNCTION public.ar_match_core(p_credit uuid, p_invoice uuid, p_amount numeric, p_source text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare c customer_ledger_entries%rowtype; i customer_ledger_entries%rowtype;
begin
  if p_amount is null or p_amount <= 0 then raise exception 'Nothing to match.'; end if;
  select * into c from customer_ledger_entries where id = p_credit for update;
  select * into i from customer_ledger_entries where id = p_invoice for update;
  if c.id is null or i.id is null or c.customer_id is distinct from i.customer_id then raise exception 'The payment and the invoice are not for the same customer.'; end if;
  if c.amount >= 0 or c.remaining_amount > -p_amount then raise exception 'That payment or credit no longer has % unused. Refresh and try again.', p_amount; end if;
  if i.document_type not in ('invoice', 'debit_note') or i.remaining_amount < p_amount then raise exception 'That invoice no longer has % unpaid. Refresh and try again.', p_amount; end if;
  update customer_ledger_entries set remaining_amount = remaining_amount + p_amount, is_open = (remaining_amount + p_amount) < 0,
         closed_at = case when (remaining_amount + p_amount) < 0 then null else current_date end where id = c.id;
  update customer_ledger_entries set remaining_amount = remaining_amount - p_amount, is_open = (remaining_amount - p_amount) > 0,
         closed_at = case when (remaining_amount - p_amount) > 0 then null else current_date end where id = i.id;
  insert into trade_credit_applications (id, side, party_id, credit_id, invoice_id, amount, applied_by, source)
  values (gen_random_uuid(), 'AR', c.customer_id, c.id, i.id, p_amount,
          coalesce(auth.uid(), '00000000-0000-0000-0000-000000000000'::uuid), coalesce(p_source, 'manual'));
end $function$
;

CREATE OR REPLACE FUNCTION public.ar_auto_apply_credit(p_credit uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare c customer_ledger_entries%rowtype; inv record; v_orig text; v_left numeric; v_amt numeric; v_applied numeric := 0;
begin
  select * into c from customer_ledger_entries where id = p_credit;
  if not found or c.customer_id is null or not c.is_open or c.amount >= 0 or c.remaining_amount >= 0 then return 0; end if;
  perform 1 from customers where id = c.customer_id for update;
  select * into c from customer_ledger_entries where id = p_credit for update;
  if not c.is_open or c.remaining_amount >= 0 then return 0; end if;
  select substring(v.notes from '((?:SI|CS)-[0-9]+-[0-9]+)') into v_orig from vouchers v where v.ref = c.document_ref order by v.created_at desc limit 1;
  v_left := -c.remaining_amount;
  for inv in select id, remaining_amount from customer_ledger_entries
              where customer_id = c.customer_id and document_type in ('invoice', 'debit_note') and is_open and remaining_amount > 0
              order by (document_ref is not distinct from v_orig) desc, coalesce(due_date, posting_date), posting_date, entry_number
  loop
    exit when v_left <= 0;
    v_amt := least(v_left, inv.remaining_amount);
    perform public.ar_match_core(c.id, inv.id, v_amt, 'auto');
    v_left := v_left - v_amt; v_applied := v_applied + v_amt;
  end loop;
  return v_applied;
end $function$
;

CREATE OR REPLACE FUNCTION public.ar_auto_apply_to_invoice(p_invoice uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare i customer_ledger_entries%rowtype; cr record; v_left numeric; v_amt numeric; v_applied numeric := 0;
begin
  select * into i from customer_ledger_entries where id = p_invoice;
  if not found or i.customer_id is null or not i.is_open or i.remaining_amount <= 0 or i.document_type not in ('invoice', 'debit_note') then return 0; end if;
  if not exists (select 1 from customer_ledger_entries where customer_id = i.customer_id and is_open and amount < 0 and remaining_amount < 0) then return 0; end if;
  perform 1 from customers where id = i.customer_id for update;
  select remaining_amount into v_left from customer_ledger_entries where id = p_invoice for update;
  for cr in select id, remaining_amount from customer_ledger_entries
             where customer_id = i.customer_id and is_open and amount < 0 and remaining_amount < 0
             order by posting_date, entry_number
  loop
    exit when v_left <= 0;
    v_amt := least(v_left, -cr.remaining_amount);
    perform public.ar_match_core(cr.id, p_invoice, v_amt, 'auto');
    v_left := v_left - v_amt; v_applied := v_applied + v_amt;
  end loop;
  return v_applied;
end $function$
;

CREATE OR REPLACE FUNCTION public.ar_auto_apply_trg()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  if new.amount < 0 then perform public.ar_auto_apply_credit(new.id);
  else perform public.ar_auto_apply_to_invoice(new.id);
  end if;
  return null;
end $function$
;

CREATE OR REPLACE FUNCTION public.ar_assert_can_match()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform public.assert_staff_caller();
  if not public.staff_can_post(array['accounting.receipt']) then
    raise exception 'You need the receipts permission to change how payments are matched.' using errcode = '42501';
  end if;
end $function$
;

CREATE OR REPLACE FUNCTION public.ar_match(p_credit uuid, p_invoice uuid, p_amount numeric DEFAULT NULL::numeric)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_cust uuid; v_amt numeric;
begin
  perform public.ar_assert_can_match();
  select customer_id into v_cust from customer_ledger_entries where id = p_credit;
  perform 1 from customers where id = v_cust for update;
  select least(-c.remaining_amount, i.remaining_amount) into v_amt
    from customer_ledger_entries c, customer_ledger_entries i where c.id = p_credit and i.id = p_invoice;
  v_amt := least(coalesce(p_amount, v_amt), v_amt);
  if v_amt is null or v_amt <= 0 then raise exception 'Nothing to match: the payment is fully used or the invoice is fully paid.'; end if;
  perform public.ar_match_core(p_credit, p_invoice, round(v_amt, 2), 'manual');
  return v_amt;
end $function$
;

CREATE OR REPLACE FUNCTION public.ar_unmatch(p_application uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare a trade_credit_applications%rowtype; c customer_ledger_entries%rowtype; i customer_ledger_entries%rowtype;
begin
  perform public.ar_assert_can_match();
  select * into a from trade_credit_applications where id = p_application and side = 'AR';
  if not found then raise exception 'That match was not found.'; end if;
  perform 1 from customers where id = a.party_id for update;
  select * into a from trade_credit_applications where id = p_application for update;
  if a.reversed_at is not null then raise exception 'That match was already undone.'; end if;
  select * into c from customer_ledger_entries where id = a.credit_id for update;
  select * into i from customer_ledger_entries where id = a.invoice_id for update;
  if c.id is null or i.id is null then raise exception 'The payment or invoice behind this match no longer exists.'; end if;
  if c.remaining_amount - a.amount < c.amount or i.remaining_amount + a.amount > i.amount then
    raise exception 'This match cannot be undone as it stands. Use Rebuild matching for this customer.';
  end if;
  update customer_ledger_entries set remaining_amount = remaining_amount - a.amount, is_open = true, closed_at = null where id = c.id;
  update customer_ledger_entries set remaining_amount = remaining_amount + a.amount, is_open = true, closed_at = null where id = i.id;
  update trade_credit_applications set reversed_at = now(), reversed_by = auth.uid() where id = a.id;
end $function$
;

CREATE OR REPLACE FUNCTION public.ar_rebuild_matching(p_customer uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare cr record; inv record; v_orig text; v_left numeric; v_amt numeric; v_n int := 0;
begin
  perform public.ar_assert_can_match();
  perform 1 from customers where id = p_customer for update;
  if not found then raise exception 'Customer not found.'; end if;
  update trade_credit_applications set reversed_at = now(), reversed_by = auth.uid()
   where party_id = p_customer and side = 'AR' and reversed_at is null;
  update customer_ledger_entries set remaining_amount = amount, is_open = (amount <> 0), closed_at = case when amount <> 0 then null else closed_at end
   where customer_id = p_customer;
  for cr in select id, document_ref, document_type, amount from customer_ledger_entries
             where customer_id = p_customer and amount < 0 order by posting_date, entry_number
  loop
    v_orig := null;
    if cr.document_type = 'credit_note' then
      select substring(v.notes from '((?:SI|CS)-[0-9]+-[0-9]+)') into v_orig from vouchers v where v.ref = cr.document_ref order by v.created_at desc limit 1;
    end if;
    v_left := -cr.amount;
    for inv in select id, remaining_amount from customer_ledger_entries
                where customer_id = p_customer and document_type in ('invoice', 'debit_note') and is_open and remaining_amount > 0
                order by (document_ref is not distinct from v_orig) desc, coalesce(due_date, posting_date), posting_date, entry_number
    loop
      exit when v_left <= 0;
      v_amt := least(v_left, inv.remaining_amount);
      perform public.ar_match_core(cr.id, inv.id, v_amt, 'rebuild');
      v_left := v_left - v_amt; v_n := v_n + 1;
    end loop;
  end loop;
  return jsonb_build_object('matches', v_n,
    'unpaid', (select coalesce(sum(remaining_amount), 0) from customer_ledger_entries where customer_id = p_customer and is_open and remaining_amount > 0),
    'unused_credit', (select coalesce(-sum(remaining_amount), 0) from customer_ledger_entries where customer_id = p_customer and is_open and remaining_amount < 0),
    'balance', (select balance from customers where id = p_customer));
end $function$
;

CREATE OR REPLACE FUNCTION public.ar_matching(p_customer uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform public.assert_staff_caller();
  if not public.is_staff() and coalesce(auth.role(), '') in ('authenticated', 'anon') then raise exception 'Staff only.' using errcode = '42501'; end if;
  return jsonb_build_object(
    'balance', (select balance from customers where id = p_customer),
    'can_change', public.staff_can_post(array['accounting.receipt']),
    'credits', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'ref', e.document_ref, 'type', e.document_type, 'date', e.posting_date,
                  'amount', -e.amount, 'unused', -e.remaining_amount) order by e.posting_date, e.entry_number)
                from customer_ledger_entries e where e.customer_id = p_customer and e.is_open and e.amount < 0 and e.remaining_amount < 0), '[]'::jsonb),
    'invoices', coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'ref', e.document_ref, 'type', e.document_type, 'date', e.posting_date, 'due', e.due_date,
                  'amount', e.amount, 'unpaid', e.remaining_amount) order by coalesce(e.due_date, e.posting_date), e.posting_date, e.entry_number)
                from customer_ledger_entries e where e.customer_id = p_customer and e.is_open and e.remaining_amount > 0 and e.document_type in ('invoice', 'debit_note')), '[]'::jsonb),
    'matches', coalesce((select jsonb_agg(m order by (m->>'at') desc) from (
                select jsonb_build_object('id', a.id, 'amount', a.amount, 'at', a.created_at, 'source', a.source,
                  'credit_ref', c.document_ref, 'credit_type', c.document_type, 'credit_date', c.posting_date,
                  'invoice_ref', i.document_ref, 'invoice_date', i.posting_date,
                  'by', coalesce((select pu.full_name from auth.users au join public.users pu on lower(pu.email) = lower(au.email) where au.id = a.applied_by limit 1), 'System')) as m
                from trade_credit_applications a
                join customer_ledger_entries c on c.id = a.credit_id
                join customer_ledger_entries i on i.id = a.invoice_id
                where a.party_id = p_customer and a.side = 'AR' and a.reversed_at is null
                order by a.created_at desc limit 300) q), '[]'::jsonb),
    'unrecorded', (select count(*) from customer_ledger_entries e where e.customer_id = p_customer and e.amount < 0
                    and e.remaining_amount > e.amount
                    and (e.remaining_amount - e.amount) > coalesce((select sum(a.amount) from trade_credit_applications a where a.credit_id = e.id and a.reversed_at is null), 0) + 0.5)
  );
end $function$
;

revoke all on function public.ar_match_core(uuid, uuid, numeric, text) from public, anon, authenticated;
revoke all on function public.ar_auto_apply_credit(uuid) from public, anon, authenticated;
revoke all on function public.ar_auto_apply_to_invoice(uuid) from public, anon, authenticated;
revoke all on function public.ar_auto_apply_trg() from public, anon, authenticated;
revoke all on function public.ar_assert_can_match() from public, anon;
revoke all on function public.ar_match(uuid, uuid, numeric) from public, anon;
revoke all on function public.ar_unmatch(uuid) from public, anon;
revoke all on function public.ar_rebuild_matching(uuid) from public, anon;
revoke all on function public.ar_matching(uuid) from public, anon;
grant execute on function public.ar_match(uuid, uuid, numeric), public.ar_unmatch(uuid), public.ar_rebuild_matching(uuid), public.ar_matching(uuid), public.ar_assert_can_match() to authenticated;

create trigger trg_ar_auto_apply_invoice
  after insert on public.customer_ledger_entries
  for each row
  when (new.document_type in ('invoice', 'debit_note') and new.is_open and new.remaining_amount > 0)
  execute function public.ar_auto_apply_trg();

do $m$
declare d text;
begin
  d := pg_get_functiondef('public.post_trade_voucher'::regproc);
  if position('trade_credit_applications' in d) = 0 then
    execute public._replace_once(d, $q$title),extref),-amt,-rest,rest>0,jid);$q$, $q$title),extref),-amt,-rest,rest>0,jid);
    -- keep a record of which invoices this receipt paid, so the match can be undone and redone later
    insert into trade_credit_applications(id,side,party_id,credit_id,invoice_id,amount,applied_by,source)
      select gen_random_uuid(),'AR',cid,(select e.id from customer_ledger_entries e where e.customer_id=cid and e.document_type='receipt' and e.document_ref=doc order by e.entry_number desc limit 1),
             l.id,l.amount,auth.uid(),'receipt'
      from jsonb_to_recordset(p->'allocations') l(id uuid,amount numeric);$q$, 'ptv');
  end if;
  d := pg_get_functiondef('public.post_sales_invoice'::regproc);
  if position('trade_credit_applications' in d) = 0 then
    execute public._replace_once(d, $q$'Payment received against ' || v_ref, -v_paid, 0, false, v_rj);$q$, $q$'Payment received against ' || v_ref, -v_paid, 0, false, v_rj);
    -- keep a record that this payment went to this invoice, so the match can be undone and redone later
    insert into trade_credit_applications (id, side, party_id, credit_id, invoice_id, amount, applied_by, source)
    select gen_random_uuid(), 'AR', v_cust.id, rc.id, iv.id, v_paid, coalesce(auth.uid(), '00000000-0000-0000-0000-000000000000'::uuid), 'receipt'
      from customer_ledger_entries rc, customer_ledger_entries iv
     where rc.customer_id = v_cust.id and rc.document_type = 'receipt' and rc.document_ref = v_receipt_ref
       and iv.customer_id = v_cust.id and iv.document_type = 'invoice' and iv.document_ref = v_ref;$q$, 'psi');
  end if;

  insert into trade_credit_applications (id, side, party_id, credit_id, invoice_id, amount, applied_by, source, created_at)
  select gen_random_uuid(), 'AR', rc.customer_id, rc.id, iv.id, (al->>'amount')::numeric,
         '00000000-0000-0000-0000-000000000000'::uuid, 'receipt', v.created_at
    from vouchers v
    join customer_ledger_entries rc on rc.document_ref = v.ref and rc.document_type = 'receipt' and rc.customer_id = v.customer_id
    cross join lateral jsonb_array_elements(v.posting_result->'allocations') al
    join customer_ledger_entries iv on iv.id = (al->>'id')::uuid and iv.customer_id = rc.customer_id
   where v.type = 'cash_receipt' and v.status = 'posted' and jsonb_typeof(v.posting_result->'allocations') = 'array'
     and (al->>'amount')::numeric > 0
     and not exists (select 1 from trade_credit_applications a where a.credit_id = rc.id);
end $m$;
