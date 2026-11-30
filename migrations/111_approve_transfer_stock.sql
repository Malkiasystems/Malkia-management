CREATE OR REPLACE FUNCTION public.approve_transfer_request(p_request_id uuid, p_approver_id uuid, p_comment text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $function$
DECLARE
  v_request           stock_transfer_requests%ROWTYPE;
  v_approver          users%ROWTYPE;
  v_from_loc          stock_locations%ROWTYPE;
  v_to_loc            stock_locations%ROWTYPE;
  v_line              JSONB;
  v_product_id        UUID;
  v_qty               NUMERIC;
  v_cost              NUMERIC;
  v_available         NUMERIC;
  v_journal_id        UUID;
  v_voucher_id        UUID;
  v_voucher_ref       TEXT;
  v_total_value       NUMERIC := 0;
  v_is_super_admin    BOOLEAN;
  v_can_approve       BOOLEAN;
  v_today             DATE := CURRENT_DATE;
BEGIN
  PERFORM public.assert_staff_caller();
  IF NOT EXISTS (SELECT 1 FROM users WHERE id=p_approver_id AND is_active AND
    (id=auth.uid() OR lower(email)=lower(auth.jwt()->>'email'))) THEN RAISE EXCEPTION 'Invalid approving user'; END IF;
  -- Lock the request row to prevent double-approval
  SELECT * INTO v_request
    FROM stock_transfer_requests
    WHERE id = p_request_id
    FOR UPDATE;

  IF v_request.id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Request not found');
  END IF;

  IF v_request.status <> 'pending' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Request is ' || v_request.status || ', cannot approve');
  END IF;

  -- Block self-approval
  IF v_request.requested_by = p_approver_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'Cannot approve your own request');
  END IF;

  -- Load approver
  SELECT * INTO v_approver FROM users WHERE id = p_approver_id;
  IF v_approver.id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Approver not found');
  END IF;
  IF NOT v_approver.is_active THEN
    RETURN jsonb_build_object('success', false, 'error', 'Approver account is not active');
  END IF;

  -- Authorization rule:
  --   approver must be at the source location, OR a super admin
  --   (super admin = 40+ permissions, same heuristic as the frontend useAuth.isSuperAdmin)
  v_is_super_admin := COALESCE(jsonb_array_length(to_jsonb(v_approver.permissions)), 0) >= 40;

  v_can_approve :=
    v_is_super_admin
    OR v_approver.allowed_location_id IS NULL  -- unrestricted users count as approvers everywhere
    OR v_approver.allowed_location_id = v_request.from_location_id;

  IF NOT v_can_approve THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Only a user assigned to the source location or a super admin can approve this request'
    );
  END IF;

  -- Load locations
  SELECT * INTO v_from_loc FROM stock_locations WHERE id = v_request.from_location_id;
  SELECT * INTO v_to_loc   FROM stock_locations WHERE id = v_request.to_location_id;

  IF v_from_loc.id IS NULL OR v_to_loc.id IS NULL OR v_from_loc.id=v_to_loc.id OR
     jsonb_typeof(v_request.lines) IS DISTINCT FROM 'array' OR jsonb_array_length(v_request.lines)=0 THEN
    RETURN jsonb_build_object('success',false,'error','Choose two locations and at least one item');
  END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(v_request.lines) l WHERE l->>'productId' IS NULL OR
      coalesce((l->>'qty')::numeric,0)<=0 OR coalesce((l->>'cost')::numeric,0)<0) THEN
    RETURN jsonb_build_object('success',false,'error','Invalid transfer quantity or cost');
  END IF;
  FOR v_product_id,v_qty,v_cost IN
    SELECT (l->>'productId')::uuid,sum((l->>'qty')::numeric),sum((l->>'qty')::numeric*coalesce((l->>'cost')::numeric,0))
    FROM jsonb_array_elements(v_request.lines) l GROUP BY 1 ORDER BY 1
  LOOP
    PERFORM 1 FROM products WHERE id=v_product_id FOR UPDATE;
    SELECT qty_on_hand INTO v_available FROM product_locations
      WHERE product_id=v_product_id AND location_id=v_from_loc.id FOR UPDATE;
    IF v_available IS NULL OR v_available<v_qty THEN
      RETURN jsonb_build_object('success',false,'error','Insufficient stock at '||v_from_loc.code||' for this request');
    END IF;
    v_total_value:=v_total_value+v_cost;
  END LOOP;

  -- Generate a stock_transfer voucher ref (STP series). We just append the
  -- request ref so the trail is obvious in registers.
  v_voucher_ref := 'STP-' || v_request.ref;

  -- Insert journal (memo only — total value unchanged across locations)
  INSERT INTO journals (ref, posting_date, description, journal_type, source_type, source_ref, posted_by, status)
  VALUES (
    'JV-' || v_voucher_ref,
    v_today,
    'Stock Transfer (request) — ' || v_from_loc.code || ' — ' || v_from_loc.name ||
      ' → ' || v_to_loc.code || ' — ' || v_to_loc.name || ' — ' || v_voucher_ref,
    'stock_transfer',
    'stock_transfer',
    v_voucher_ref,
    v_approver.full_name,
    'posted'
  )
  RETURNING id INTO v_journal_id;

  -- Insert voucher
  INSERT INTO vouchers (ref, type, posting_date, description, total_amount, status, journal_id, notes, posted_by)
  VALUES (
    v_voucher_ref,
    'stock_transfer',
    v_today,
    'Stock Transfer — ' || v_from_loc.code || ' — ' || v_from_loc.name ||
      ' → ' || v_to_loc.code || ' — ' || v_to_loc.name,
    v_total_value,
    'posted',
    v_journal_id,
    v_from_loc.code || ' — ' || v_from_loc.name || ' → ' || v_to_loc.code || ' — ' || v_to_loc.name ||
      ' · request ' || v_request.ref ||
      CASE WHEN v_request.notes IS NOT NULL AND length(v_request.notes) > 0 THEN ' · ' || v_request.notes ELSE '' END,
    v_approver.full_name
  )
  RETURNING id INTO v_voucher_id;

  -- Per-line: ledger entries + product_locations updates
  FOR v_line IN SELECT jsonb_array_elements(v_request.lines)
  LOOP
    v_product_id := (v_line->>'productId')::UUID;
    v_qty        := (v_line->>'qty')::NUMERIC;
    v_cost       := COALESCE((v_line->>'cost')::NUMERIC, 0);

    -- transfer_out at source
    INSERT INTO item_ledger_entries (product_id, entry_type, document_type, document_ref, posting_date, qty, cost_amount, location_id)
    VALUES (v_product_id, 'transfer_out', 'stock_transfer', v_voucher_ref, v_today, -v_qty, v_cost * v_qty, v_from_loc.id);

    -- transfer_in at destination
    INSERT INTO item_ledger_entries (product_id, entry_type, document_type, document_ref, posting_date, qty, cost_amount, location_id)
    VALUES (v_product_id, 'transfer_in',  'stock_transfer', v_voucher_ref, v_today,  v_qty, v_cost * v_qty, v_to_loc.id);

    -- decrement source
    UPDATE product_locations
       SET qty_on_hand = qty_on_hand - v_qty,
           last_updated = NOW()
     WHERE product_id = v_product_id AND location_id = v_from_loc.id;

    -- upsert destination
    INSERT INTO product_locations (product_id, location_id, location_code, qty_on_hand, last_updated)
    VALUES (v_product_id, v_to_loc.id, v_to_loc.code, v_qty, NOW())
    ON CONFLICT (product_id, location_id) DO UPDATE
      SET qty_on_hand = product_locations.qty_on_hand + EXCLUDED.qty_on_hand,
          last_updated = NOW();
  END LOOP;

  -- Mark request executed
  UPDATE stock_transfer_requests
     SET status = 'executed',
         approved_by = p_approver_id,
         approved_at = NOW(),
         voucher_id = v_voucher_id,
         journal_id = v_journal_id,
         total_value = v_total_value
   WHERE id = p_request_id;

  RETURN jsonb_build_object(
    'success', true,
    'voucher_id', v_voucher_id,
    'voucher_ref', v_voucher_ref,
    'request_id', p_request_id
  );
EXCEPTION WHEN OTHERS THEN
  -- Save the error string and re-raise so the transaction rolls back cleanly
  UPDATE stock_transfer_requests
     SET execution_error = SQLERRM
   WHERE id = p_request_id;
  RAISE;
END;
$function$;
revoke all on function public.approve_transfer_request(uuid,uuid,text) from public,anon;
grant execute on function public.approve_transfer_request(uuid,uuid,text) to authenticated;
