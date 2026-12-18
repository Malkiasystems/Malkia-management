-- Credit notes: match the credit to the customer's unpaid invoices (18 Dec 2026).
--
-- A credit note lowered the customer's balance but was never matched to an
-- invoice, so invoices stayed "unpaid" beside an unused credit. Past due,
-- reminders and AR chase were wrong (S Kids showed four unpaid invoices while
-- owing nothing).
--
-- From now on every credit note line that reaches the customer statement is
-- matched on the spot: the invoice it was raised against first, then the oldest
-- unpaid. Each match is recorded in trade_credit_applications, the same record
-- the manual "apply credit" tool writes. Customer balances do not change
-- (they are the sum of amounts); only which invoices count as open.
--
-- Also here: the three credit notes that were sitting unused are matched, and
-- wholesale credit notes posted since the 2 Aug 2026 cutover that were taken
-- off retail sales (4010) are moved to wholesale sales (4011) by one journal.

CREATE OR REPLACE FUNCTION public.ar_auto_apply_credit(p_credit uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  c customer_ledger_entries%rowtype;
  inv record;
  v_orig text;
  v_left numeric;
  v_amt numeric;
  v_applied numeric := 0;
begin
  select * into c from customer_ledger_entries where id = p_credit;
  if not found or c.customer_id is null or not c.is_open or c.amount >= 0 or c.remaining_amount >= 0 then return 0; end if;
  perform 1 from customers where id = c.customer_id for update;
  select * into c from customer_ledger_entries where id = p_credit for update;
  if not c.is_open or c.remaining_amount >= 0 then return 0; end if;

  select substring(v.notes from '((?:SI|CS)-[0-9]+-[0-9]+)') into v_orig
    from vouchers v where v.ref = c.document_ref order by v.created_at desc limit 1;

  v_left := -c.remaining_amount;
  for inv in
    select id, remaining_amount from customer_ledger_entries
     where customer_id = c.customer_id and document_type in ('invoice', 'debit_note')
       and is_open and remaining_amount > 0
     order by (document_ref is not distinct from v_orig) desc, coalesce(due_date, posting_date), posting_date, entry_number
     for update
  loop
    exit when v_left <= 0;
    v_amt := least(v_left, inv.remaining_amount);
    update customer_ledger_entries
       set remaining_amount = remaining_amount - v_amt,
           is_open = (remaining_amount - v_amt) > 0,
           closed_at = case when (remaining_amount - v_amt) > 0 then closed_at else current_date end
     where id = inv.id;
    insert into trade_credit_applications (id, side, party_id, credit_id, invoice_id, amount, applied_by)
    values (gen_random_uuid(), 'AR', c.customer_id, c.id, inv.id, v_amt,
            coalesce(auth.uid(), '00000000-0000-0000-0000-000000000000'::uuid));
    v_left := v_left - v_amt;
    v_applied := v_applied + v_amt;
  end loop;

  if v_applied > 0 then
    update customer_ledger_entries
       set remaining_amount = -v_left,
           is_open = v_left > 0,
           closed_at = case when v_left > 0 then closed_at else current_date end
     where id = c.id;
  end if;
  return v_applied;
end $function$
;

CREATE OR REPLACE FUNCTION public.ar_auto_apply_credit_trg()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
begin
  perform public.ar_auto_apply_credit(new.id);
  return null;
end $function$
;

CREATE TRIGGER trg_ar_auto_apply_credit AFTER INSERT ON public.customer_ledger_entries FOR EACH ROW WHEN ((((new.document_type)::text = 'credit_note'::text) AND new.is_open AND (new.remaining_amount < (0)::numeric))) EXECUTE FUNCTION ar_auto_apply_credit_trg();

revoke all on function public.ar_auto_apply_credit(uuid) from public, anon, authenticated;
revoke all on function public.ar_auto_apply_credit_trg() from public, anon, authenticated;

do $m$
declare x record; j uuid; v_b2b uuid; v_b2c uuid; v_amt numeric;
begin
  -- recorded as applied by Joe (super admin), who approved the correction on 18 Dec 2026
  perform set_config('request.jwt.claims', '{"sub":"4ea401ea-b541-4efe-b654-a6eaa9289c45","email":"joe@malkia.co.tz","role":"authenticated"}', true);

  for x in select id from customer_ledger_entries where document_type = 'credit_note' and is_open and remaining_amount < 0 order by posting_date, entry_number loop
    perform public.ar_auto_apply_credit(x.id);
  end loop;

  select coalesce(sum(jl.debit), 0) into v_amt
    from vouchers cn
    join journals jn on jn.id = cn.journal_id and jn.status = 'posted'
    join journal_lines jl on jl.journal_id = jn.id
    join accounts a on a.id = jl.account_id and a.code = '4010'
   where cn.type = 'credit_note' and cn.status = 'posted' and cn.posting_date >= date '2026-08-02'
     and cn.notes ~ 'Orig: SI-';
  if v_amt > 0 and not exists (select 1 from journals where ref = 'JV-RECLASS-CN-2026-12-18') then
    select id into v_b2b from accounts where code = '4011';
    select id into v_b2c from accounts where code = '4010';
    insert into journals (ref, posting_date, description, journal_type, source_type, source_ref, posted_by, status)
    values ('JV-RECLASS-CN-2026-12-18', date '2026-12-18',
            'Reclass: wholesale credit notes CN-10-0007 and CN-10-0008 were taken off retail sales (4010); moved to wholesale sales (4011)',
            'journal_entry', 'journal_entry', 'JV-RECLASS-CN-2026-12-18', 'Joe Gembe (via Claude)', 'posted')
    returning id into j;
    insert into journal_lines (journal_id, line_number, account_id, description, debit, credit) values
      (j, 1, v_b2b, 'Wholesale sales reduced by credit notes CN-10-0007, CN-10-0008', v_amt, 0),
      (j, 2, v_b2c, 'Retail sales restored: credit notes were wholesale', 0, v_amt);
    perform update_account_balance(v_b2b, v_amt, 0);
    perform update_account_balance(v_b2c, 0, v_amt);
  end if;
end $m$;
