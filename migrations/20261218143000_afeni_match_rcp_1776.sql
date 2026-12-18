-- Afeni Baby Shop Mwanza: receipt RCP-10-1776 (TZS 500,000, 30 Nov 2026) reduced
-- the balance but was never matched to an invoice, so the invoices showed
-- 1,704,985 unpaid against a balance of 1,204,985. Matched oldest invoice first,
-- as Joe approved on 18 Dec 2026. Balance does not change.
-- Result: SI-10-0384 closed (492,985), SI-10-0415 reduced by 7,015 to 1,204,985.
-- Applied once on the live database on 18 Dec 2026; the guard below refuses to
-- run again because the figures no longer match.
do $m$
declare v_cust uuid; v_rcp uuid; a record; v_left numeric := 500000; v_amt numeric;
begin
  select e.customer_id, e.id into v_cust, v_rcp from customer_ledger_entries e where e.document_ref = 'RCP-10-1776' and e.document_type = 'receipt';
  if v_rcp is null then raise exception 'RCP-10-1776 not found'; end if;
  perform 1 from customers where id = v_cust for update;
  if (select balance from customers where id = v_cust) <> 1204985
     or (select coalesce(sum(remaining_amount), 0) from customer_ledger_entries where customer_id = v_cust and is_open) <> 1704985 then
    raise exception 'Afeni figures have changed since they were checked. Nothing done.';
  end if;
  for a in select id, remaining_amount from customer_ledger_entries
            where customer_id = v_cust and document_type = 'invoice' and is_open and remaining_amount > 0
            order by coalesce(due_date, posting_date), posting_date, entry_number for update loop
    exit when v_left <= 0;
    v_amt := least(v_left, a.remaining_amount);
    update customer_ledger_entries set remaining_amount = remaining_amount - v_amt, is_open = (remaining_amount - v_amt) > 0,
           closed_at = case when (remaining_amount - v_amt) > 0 then closed_at else current_date end where id = a.id;
    insert into trade_credit_applications (id, side, party_id, credit_id, invoice_id, amount, applied_by)
    values (gen_random_uuid(), 'AR', v_cust, v_rcp, a.id, v_amt, '4ea401ea-b541-4efe-b654-a6eaa9289c45');
    v_left := v_left - v_amt;
  end loop;
  if v_left <> 0 then raise exception 'Could not place the full 500,000.'; end if;
end $m$;
