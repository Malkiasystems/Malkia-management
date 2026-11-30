-- Per-submission results make retries independent of mutable document numbers.
alter table public.vouchers add column posting_request_id uuid,
  add column posting_request_hash text, add column posting_result jsonb;
create unique index vouchers_posting_request on public.vouchers(type,posting_request_id)
  where posting_request_id is not null;

CREATE OR REPLACE FUNCTION public.post_sales_invoice(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  v_cust        customers%rowtype;
  v_cust_name   text;
  v_date        date    := (p->>'date')::date;
  v_due         date    := nullif(p->>'due_date', '')::date;
  v_key uuid := coalesce((p->>'request_id')::uuid, md5(p::text)::uuid);
  v_hash text := md5((p - 'request_id')::text);
  v_existing vouchers%rowtype;
  v_result jsonb;
  v_ref         text    := nullif(btrim(coalesce(p->>'ref', '')), '');
  v_posted_by   text    := coalesce(nullif(p->>'posted_by', ''), 'Unknown');
  v_salesperson uuid    := nullif(p->>'salesperson_id', '')::uuid;
  v_loc_code    text    := nullif(p->>'location_code', '');
  v_loc         stock_locations%rowtype;
  v_has_loc     boolean := false;
  v_vat_on      boolean := coalesce((p->>'vat_enabled')::boolean, false);
  v_vat_rate    numeric := coalesce(nullif(p->>'vat_rate', '')::numeric, 18);
  v_paid        numeric := coalesce(nullif(p->>'paid_now', '')::numeric, 0);
  v_deposit     uuid    := nullif(p->>'paid_deposit_account_id', '')::uuid;
  v_pay_method  text    := coalesce(nullif(p->>'pay_method', ''), 'cash');
  v_txn         text    := nullif(btrim(coalesce(p->>'paid_transaction_id', '')), '');
  v_lines       jsonb   := coalesce(p->'lines', '[]'::jsonb);
  v_line        jsonb;
  v_prod        record;
  v_qty         numeric;
  v_amount      numeric;
  v_subtotal    numeric := 0;
  v_vat         numeric := 0;
  v_net         numeric;
  v_cogs        numeric := 0;
  v_revenue uuid; v_cogs_acc uuid; v_inv uuid; v_vat_acc uuid; v_ar uuid;
  v_journal uuid; v_voucher uuid; v_rj uuid;
  v_remaining   numeric;
  v_receipt_ref text;
  v_pattern     text;
  v_branch      text;
  v_lineno      int;
  v_n           int;
  v_need        numeric;
  v_have        numeric;
  v_dr numeric; v_cr numeric;
begin
  -- who is asking -------------------------------------------------------------
  if not wa_is_staff() then
    raise exception 'Only signed-in staff can post an invoice.' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('invoice:' || v_key,0));
  select * into v_existing from vouchers where type='sales_invoice' and posting_request_id=v_key;
  if found then
    if v_existing.posting_request_hash<>v_hash then raise exception 'This submission already posted as %. Start a new invoice.',v_existing.ref; end if;
    return v_existing.posting_result || jsonb_build_object('replayed',true);
  end if;

  -- inputs --------------------------------------------------------------------
  if v_date is null then raise exception 'Invoice date is missing.'; end if;
  if v_salesperson is null then raise exception 'Select a salesperson before posting.'; end if;
  if jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then
    raise exception 'Add at least one product.';
  end if;

  -- lock the customer for the length of the posting, so two invoices for the
  -- same customer cannot interleave
  select * into v_cust from customers where id = nullif(p->>'customer_id', '')::uuid for update;
  if not found then raise exception 'Select a customer from the database first.'; end if;
  v_cust_name := coalesce(nullif(v_cust.company, ''), v_cust.name);

  for v_line in select * from jsonb_array_elements(v_lines) loop
    v_qty := (v_line->>'qty')::numeric;
    v_amount := (v_line->>'amount')::numeric;
    if nullif(v_line->>'product_id', '') is null then raise exception 'An invoice line has no product.'; end if;
    if v_qty is null or v_qty <= 0 then raise exception 'Quantity must be greater than zero (%).', coalesce(v_line->>'name', 'line'); end if;
    if v_amount is null or v_amount < 0 then raise exception 'Line amount is invalid (%).', coalesce(v_line->>'name', 'line'); end if;
    v_subtotal := v_subtotal + v_amount;
  end loop;
  if v_subtotal <= 0 then raise exception 'Invoice total must be greater than zero.'; end if;
  if (p ? 'subtotal') and abs((p->>'subtotal')::numeric - v_subtotal) > 0.5 then
    raise exception 'The invoice total changed while posting (% on screen, % in the lines). Review the lines and post again.', (p->>'subtotal')::numeric, v_subtotal;
  end if;

  if v_vat_on then v_vat := round(v_subtotal * v_vat_rate / (100 + v_vat_rate)); end if;
  v_net := v_subtotal - v_vat;

  if v_paid < 0 then raise exception 'Advance payment cannot be negative.'; end if;
  if v_paid > v_subtotal + 0.5 then raise exception 'Advance payment (%) is more than the invoice total.', v_paid; end if;
  if v_paid > 0 and v_deposit is null then
    raise exception 'Select where the cash was deposited (cash, M-Pesa or bank account).';
  end if;

  -- location and stock --------------------------------------------------------
  if v_loc_code is not null then
    select * into v_loc from stock_locations where code = v_loc_code and is_active;
    v_has_loc := found;
  end if;

  -- lock the products involved, in a fixed order, so two postings cannot both
  -- sell the same last units
  perform 1 from products
   where id in (select nullif(l->>'product_id', '')::uuid from jsonb_array_elements(v_lines) l)
   order by id for update;

  for v_prod in
    select pr.id, pr.name, pr.qty_on_hand, sum((l->>'qty')::numeric) as need
    from jsonb_array_elements(v_lines) l join products pr on pr.id = nullif(l->>'product_id', '')::uuid
    group by pr.id, pr.name, pr.qty_on_hand
  loop
    v_need := v_prod.need;
    if v_has_loc then
      select coalesce(qty_on_hand, 0) into v_have from product_locations where product_id = v_prod.id and location_id = v_loc.id;
      v_have := coalesce(v_have, 0);
      if v_have < v_need then
        raise exception 'Insufficient stock at % (%): %. Available: %, needed: %. Transfer stock first or change location.',
          v_loc.code, v_loc.name, v_prod.name, v_have, v_need;
      end if;
    end if;
    if coalesce(v_prod.qty_on_hand, 0) < v_need then
      raise exception 'Insufficient stock: %. Available: %, needed: %.', v_prod.name, coalesce(v_prod.qty_on_hand, 0), v_need;
    end if;
  end loop;
  if (select count(distinct pr.id) from jsonb_array_elements(v_lines) l join products pr on pr.id = nullif(l->>'product_id', '')::uuid)
     <> (select count(distinct l->>'product_id') from jsonb_array_elements(v_lines) l) then
    raise exception 'A product on this invoice no longer exists.';
  end if;

  select sum(coalesce(pr.cost_price, 0) * (l->>'qty')::numeric) into v_cogs
  from jsonb_array_elements(v_lines) l join products pr on pr.id = nullif(l->>'product_id', '')::uuid;
  v_cogs := coalesce(v_cogs, 0);

  -- accounts ------------------------------------------------------------------
  select id into v_revenue  from accounts where code = '4011';
  select id into v_cogs_acc from accounts where code = '5010';
  select id into v_inv      from accounts where code = '1110';
  select id into v_vat_acc  from accounts where code = '2020';
  select id into v_ar       from accounts where code = '1050';
  if v_revenue is null or v_cogs_acc is null or v_inv is null or v_ar is null then
    raise exception 'Required GL accounts not found.';
  end if;
  if v_vat > 0 and v_vat_acc is null then raise exception 'VAT account 2020 not found.'; end if;

  -- reference: use the number shown on the form if it is still free, otherwise
  -- take the next one. One posting at a time per series.
  if v_ref is null then raise exception 'Invoice number is missing.'; end if;
  v_branch  := split_part(v_ref, '-', 2);
  v_pattern := split_part(v_ref, '-', 1) || '-' || v_branch || '-';
  perform pg_advisory_xact_lock(hashtext('voucher-ref:' || v_pattern));
  if exists (select 1 from journals where ref = 'JV-' || v_ref) or exists (select 1 from vouchers where ref = v_ref) then
    select v_pattern || lpad((coalesce(max(seq), 0) + 1)::text, 4, '0') into v_ref from (
      select nullif(regexp_replace(substr(ref, length(v_pattern) + 1), '\D', '', 'g'), '')::int as seq from vouchers where ref like v_pattern || '%'
      union all
      select nullif(regexp_replace(substr(source_ref, length(v_pattern) + 1), '\D', '', 'g'), '')::int from journals where source_ref like v_pattern || '%'
    ) s;
  end if;

  -- 1. accounting entry -------------------------------------------------------
  insert into journals (ref, posting_date, description, journal_type, source_type, source_ref, posted_by, status)
  values ('JV-' || v_ref, v_date, 'Sales Invoice — ' || v_cust_name || ' — ' || v_ref, 'sales_invoice', 'sales_invoice', v_ref, v_posted_by, 'posted')
  returning id into v_journal;

  v_lineno := 2;
  insert into journal_lines (journal_id, line_number, account_id, description, debit, credit) values
    (v_journal, 1, v_ar,      'AR — ' || v_cust_name || ' — ' || v_ref, v_subtotal, 0),
    (v_journal, 2, v_revenue, 'Revenue — ' || v_ref, 0, v_net);
  if v_vat > 0 then
    v_lineno := v_lineno + 1;
    insert into journal_lines (journal_id, line_number, account_id, description, debit, credit)
    values (v_journal, v_lineno, v_vat_acc, 'VAT — ' || v_ref, 0, v_vat);
  end if;
  insert into journal_lines (journal_id, line_number, account_id, description, debit, credit) values
    (v_journal, v_lineno + 1, v_cogs_acc, 'COGS — ' || v_ref, v_cogs, 0),
    (v_journal, v_lineno + 2, v_inv,      'Inventory out — ' || v_ref, 0, v_cogs);

  perform update_account_balance(jl.account_id, jl.debit, jl.credit) from journal_lines jl where jl.journal_id = v_journal;

  -- 2. the invoice ------------------------------------------------------------
  insert into vouchers (ref, type, posting_date, description, subtotal, vat_amount, total_amount, status, customer_id, journal_id,
                        salesperson_id, notes, posted_by, due_date, payment_terms, po_reference, delivery_address)
  values (v_ref, 'sales_invoice', v_date, 'Sales Invoice — ' || v_cust_name, v_net, v_vat, v_subtotal, 'posted', v_cust.id, v_journal,
          v_salesperson, nullif(p->>'notes', ''), v_posted_by, v_due, nullif(p->>'payment_terms', ''),
          nullif(btrim(coalesce(p->>'po_reference', '')), ''), nullif(btrim(coalesce(p->>'delivery_address', '')), ''))
  returning id into v_voucher;

  if coalesce((p->>'hold_for_approval')::boolean, false) then
    begin
      insert into invoice_payment_holds (voucher_id, ref, customer_name, amount, status, requested_by, requested_by_name)
      values (v_voucher, v_ref, v_cust_name, v_subtotal, 'pending', nullif(p->>'requested_by', '')::uuid, nullif(p->>'requested_by_name', ''));
    exception when others then null;   -- as before: the hold record is best-effort
    end;
  end if;

  -- 3. lines, stock, stock ledger, location stock -------------------------------
  for v_line in select * from jsonb_array_elements(v_lines) loop
    select pr.id, pr.cost_price into v_prod from products pr where pr.id = nullif(v_line->>'product_id', '')::uuid;
    v_qty := (v_line->>'qty')::numeric;
    v_amount := (v_line->>'amount')::numeric;

    insert into voucher_lines (voucher_id, line_number, product_id, description, qty, unit_cost, unit_price, subtotal, discount_pct, vat_amount, total)
    values (v_voucher, (v_line->>'line_number')::int, v_prod.id, v_line->>'name', v_qty, v_prod.cost_price,
            (v_line->>'price')::numeric, v_amount, coalesce(nullif(v_line->>'discount_pct', '')::numeric, 0),
            case when v_vat > 0 then round(v_amount * v_vat_rate / (100 + v_vat_rate)) else 0 end, v_amount);

    perform deduct_stock_allow_negative(v_prod.id, v_qty::integer);

    insert into item_ledger_entries (product_id, entry_type, document_type, document_ref, posting_date, qty, cost_amount, location_id)
    values (v_prod.id, 'sale', 'sales_invoice', v_ref, v_date, -v_qty, abs(coalesce(v_prod.cost_price, 0) * v_qty), case when v_has_loc then v_loc.id else null end);

    if v_has_loc then
      insert into product_locations (product_id, location_id, location_code, qty_on_hand, last_updated)
      values (v_prod.id, v_loc.id, v_loc.code, 0, now())
      on conflict (product_id, location_id) do update
        set qty_on_hand = greatest(0, coalesce(product_locations.qty_on_hand, 0) - v_qty), location_code = excluded.location_code, last_updated = now();
    end if;
  end loop;

  -- 4. the customer -------------------------------------------------------------
  update customers set last_purchase_date = v_date, last_purchase_amount = v_subtotal where id = v_cust.id;

  -- 5. the line on the customer's statement (the balance follows from it) ---------
  v_remaining := greatest(0, v_subtotal - v_paid);
  insert into customer_ledger_entries (customer_id, posting_date, document_type, document_ref, description, amount, remaining_amount, due_date, is_open, journal_id)
  values (v_cust.id, v_date, 'invoice', v_ref, 'Sales Invoice — ' || v_cust_name, v_subtotal, v_remaining, v_due, v_remaining > 0.5, v_journal);

  -- 6. money paid at the time of invoicing ---------------------------------------
  if v_paid > 0 then
    v_pattern := 'RCP-' || v_branch || '-';
    perform pg_advisory_xact_lock(hashtext('voucher-ref:' || v_pattern));
    select v_pattern || lpad((coalesce(max(seq), 0) + 1)::text, 4, '0') into v_receipt_ref from (
      select nullif(regexp_replace(substr(ref, length(v_pattern) + 1), '\D', '', 'g'), '')::int as seq from vouchers where ref like v_pattern || '%'
      union all
      select nullif(regexp_replace(substr(source_ref, length(v_pattern) + 1), '\D', '', 'g'), '')::int from journals where source_ref like v_pattern || '%'
    ) s;

    insert into journals (ref, posting_date, description, journal_type, source_type, source_ref, posted_by, status)
    values ('JV-' || v_receipt_ref, v_date, 'Customer Receipt (advance on ' || v_ref || ') — ' || v_cust_name || ' — ' || v_receipt_ref,
            'cash_receipt', 'cash_receipt', v_receipt_ref, v_posted_by, 'posted')
    returning id into v_rj;

    insert into journal_lines (journal_id, line_number, account_id, description, debit, credit) values
      (v_rj, 1, v_deposit, 'Received from ' || v_cust_name || ' — advance on ' || v_ref, v_paid, 0),
      (v_rj, 2, v_ar,      'AR payment — ' || v_cust_name || ' — ' || v_ref, 0, v_paid);
    perform update_account_balance(v_deposit, v_paid, 0);
    perform update_account_balance(v_ar, 0, v_paid);

    insert into vouchers (ref, type, posting_date, description, total_amount, status, journal_id, payment_method, notes, posted_by, customer_id)
    values (v_receipt_ref, 'cash_receipt', v_date, 'Customer Receipt (advance on ' || v_ref || ') — ' || v_cust_name, v_paid, 'posted', v_rj, v_pay_method,
            case when v_txn is not null then 'Advance payment for ' || v_ref || ' · ' || upper(v_pay_method) || ' ref: ' || v_txn
                 else 'Advance payment for ' || v_ref end,
            v_posted_by, v_cust.id);

    insert into customer_ledger_entries (customer_id, posting_date, document_type, document_ref, description, amount, remaining_amount, is_open, journal_id)
    values (v_cust.id, v_date, 'receipt', v_receipt_ref, 'Payment received against ' || v_ref, -v_paid, 0, false, v_rj);
  end if;

  -- 7. final checks: refuse to finish unless every part is really there ------------
  select coalesce(sum(debit), 0), coalesce(sum(credit), 0) into v_dr, v_cr from journal_lines where journal_id = v_journal;
  if abs(v_dr - v_cr) > 0.01 then raise exception 'Posting stopped: the accounting entry does not balance (debits %, credits %).', v_dr, v_cr; end if;
  v_n := jsonb_array_length(v_lines);
  if (select count(*) from voucher_lines where voucher_id = v_voucher) <> v_n then raise exception 'Posting stopped: not every invoice line was saved.'; end if;
  if (select count(*) from item_ledger_entries where document_ref = v_ref and document_type = 'sales_invoice') <> v_n then raise exception 'Posting stopped: stock was not taken out for every line.'; end if;
  if not exists (select 1 from customer_ledger_entries where document_ref = v_ref and document_type = 'invoice' and customer_id = v_cust.id) then
    raise exception 'Posting stopped: the invoice did not reach the customer statement.';
  end if;

  v_result := jsonb_build_object(
    'ref', v_ref, 'voucher_id', v_voucher, 'journal_id', v_journal, 'receipt_ref', v_receipt_ref,
    'subtotal', v_net, 'vat', v_vat, 'total', v_subtotal, 'paid', v_paid, 'remaining', v_remaining,
    'customer_balance', (select balance from customers where id = v_cust.id)
  );
  update vouchers set posting_request_id=v_key, posting_request_hash=v_hash,posting_result=v_result where id=v_voucher;
  return v_result;
end
$function$;

CREATE OR REPLACE FUNCTION public.dispatch_stock_transfer(p_ref text, p_user_id uuid, p_from_location_id uuid, p_to_location_id uuid, p_lines jsonb, p_notes text DEFAULT NULL::text, p_instant boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_user users%ROWTYPE; v_from stock_locations%ROWTYPE; v_to stock_locations%ROWTYPE;
  v_line jsonb; v_pid uuid; v_qty numeric; v_cost numeric; v_avail numeric;
  v_total numeric := 0; v_super boolean; v_journal_id uuid; v_voucher_id uuid;
  v_req_id uuid; v_today date := CURRENT_DATE; v_status text;
BEGIN
  PERFORM public.assert_staff_caller();
  IF p_from_location_id = p_to_location_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'Source and destination must differ');
  END IF;
  IF p_lines IS NULL OR jsonb_array_length(p_lines) = 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'No lines to transfer');
  END IF;

  SELECT * INTO v_user FROM users WHERE id = p_user_id;
  IF v_user.id IS NULL OR NOT v_user.is_active THEN
    RETURN jsonb_build_object('success', false, 'error', 'User not found or inactive');
  END IF;

  v_super := COALESCE(jsonb_array_length(to_jsonb(v_user.permissions)), 0) >= 40;
  IF NOT (v_super OR v_user.allowed_location_id IS NULL OR v_user.allowed_location_id = p_from_location_id) THEN
    RETURN jsonb_build_object('success', false, 'error', 'You can only dispatch from your assigned location');
  END IF;
  IF p_instant AND NOT v_super THEN
    RETURN jsonb_build_object('success', false, 'error', 'Only a super admin can post an instant transfer');
  END IF;

  SELECT * INTO v_from FROM stock_locations WHERE id = p_from_location_id;
  SELECT * INTO v_to   FROM stock_locations WHERE id = p_to_location_id;
  IF v_from.id IS NULL OR v_to.id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Location not found');
  END IF;

  -- All dispatches lock products and source bins in the same order before validating totals.
  perform 1 from products pr where pr.id in (
    select (x->>'productId')::uuid from jsonb_array_elements(p_lines) x
  ) order by pr.id for update;
  for v_pid, v_qty in
    select (x->>'productId')::uuid,sum((x->>'qty')::numeric)
    from jsonb_array_elements(p_lines) x group by 1 order by 1
  loop
    select b.qty_on_hand into v_avail from product_locations b
      where b.product_id=v_pid and b.location_id=v_from.id for update;
    if not found or coalesce(v_avail,0)<v_qty then
      return jsonb_build_object('success',false,'error','Insufficient combined stock at ' || v_from.code);
    end if;
  end loop;

  FOR v_line IN SELECT jsonb_array_elements(p_lines) LOOP
    v_pid := (v_line->>'productId')::uuid;
    v_qty := (v_line->>'qty')::numeric;
    v_cost := COALESCE((v_line->>'cost')::numeric, 0);
    IF v_qty IS NULL OR v_qty <= 0 THEN
      RETURN jsonb_build_object('success', false, 'error', 'Invalid quantity in one or more lines');
    END IF;
    v_total := v_total + v_qty * v_cost;
  END LOOP;

  v_status := CASE WHEN p_instant THEN 'completed' ELSE 'in_transit' END;

  INSERT INTO journals (ref, posting_date, description, journal_type, source_type, source_ref, posted_by, status)
  VALUES ('JV-' || p_ref, v_today,
    'Stock Transfer — ' || v_from.code || ' → ' || v_to.code || ' — ' || p_ref,
    'stock_transfer', 'stock_transfer', p_ref, v_user.full_name, 'posted')
  RETURNING id INTO v_journal_id;

  INSERT INTO vouchers (ref, type, posting_date, description, total_amount, status, journal_id, notes, posted_by)
  VALUES (p_ref, 'stock_transfer', v_today,
    'Stock Transfer — ' || v_from.code || ' — ' || v_from.name || ' → ' || v_to.code || ' — ' || v_to.name,
    v_total, 'posted', v_journal_id,
    v_from.code || ' — ' || v_from.name || ' → ' || v_to.code || ' — ' || v_to.name ||
      COALESCE(' · ' || NULLIF(p_notes, ''), ''),
    v_user.full_name)
  RETURNING id INTO v_voucher_id;

  INSERT INTO stock_transfer_requests
    (ref, requested_by, from_location_id, to_location_id, status, notes, lines, total_value,
     voucher_id, journal_id, requested_at, updated_at, instant, accepted_by, accepted_at)
  VALUES
    (p_ref, p_user_id, p_from_location_id, p_to_location_id, v_status, p_notes, p_lines, v_total,
     v_voucher_id, v_journal_id, now(), now(), p_instant,
     CASE WHEN p_instant THEN p_user_id ELSE NULL END,
     CASE WHEN p_instant THEN now() ELSE NULL END)
  RETURNING id INTO v_req_id;

  FOR v_line IN SELECT jsonb_array_elements(p_lines) LOOP
    v_pid := (v_line->>'productId')::uuid;
    v_qty := (v_line->>'qty')::numeric;
    v_cost := COALESCE((v_line->>'cost')::numeric, 0);

    INSERT INTO item_ledger_entries (product_id, entry_type, document_type, document_ref, posting_date, qty, cost_amount, location_id)
    VALUES (v_pid, 'transfer_out', 'stock_transfer', p_ref, v_today, -v_qty, v_cost * v_qty, v_from.id);

    UPDATE product_locations SET qty_on_hand = qty_on_hand - v_qty, last_updated = now()
      WHERE product_id = v_pid AND location_id = v_from.id;

    IF p_instant THEN
      INSERT INTO item_ledger_entries (product_id, entry_type, document_type, document_ref, posting_date, qty, cost_amount, location_id)
      VALUES (v_pid, 'transfer_in', 'stock_transfer', p_ref, v_today, v_qty, v_cost * v_qty, v_to.id);
      INSERT INTO product_locations (product_id, location_id, location_code, qty_on_hand, last_updated)
      VALUES (v_pid, v_to.id, v_to.code, v_qty, now())
      ON CONFLICT (product_id, location_id) DO UPDATE
        SET qty_on_hand = product_locations.qty_on_hand + EXCLUDED.qty_on_hand, last_updated = now();
    END IF;
  END LOOP;

  RETURN jsonb_build_object('success', true, 'transfer_id', v_req_id, 'voucher_id', v_voucher_id, 'ref', p_ref, 'status', v_status);
END;
$function$;
