-- Stock value and the books must move together.
--
-- Until now, editing a product's cost price on the Inventory page saved the new
-- price and posted nothing. The Inventory page (quantity x cost) changed at once
-- while Inventory in the books (account 1110) stayed put, so every edit pushed
-- the two figures apart for good.
--
-- product_set_cost() is now the only way the app changes a cost price by hand.
-- In ONE transaction it:
--   1. locks the product,
--   2. saves the new cost,
--   3. posts the difference (new cost - old cost) x quantity in stock to the books:
--        cost goes up   -> Dr Inventory 1110 / Cr Stock Variance 6850
--        cost goes down -> Dr Stock Variance 6850 / Cr Inventory 1110
-- If the entry cannot be posted, the cost is not changed either.
--
-- Who may do it: staff holding inventory.adjust (the stock adjustment permission)
-- and super admins. A call that does not change the cost needs no permission and
-- posts nothing, so ordinary edits to a product's name or selling price still work
-- for everyone who could make them before.
--
-- Additive only: a new function. Nothing existing is changed. Run BEFORE the code.

create or replace function public.product_set_cost(p_product uuid, p_new_cost numeric, p_reason text default null)
returns jsonb
language plpgsql
set search_path to 'public', 'pg_temp'
as $function$
declare
  actor users%rowtype; prod products%rowtype;
  v_old numeric; v_qty numeric; v_delta numeric;
  v_inv uuid; v_var uuid; v_j uuid; v_desc text;
begin
  perform assert_staff_caller();
  if p_new_cost is null or p_new_cost < 0 then raise exception 'Cost price must be zero or more.'; end if;

  select * into strict prod from products where id = p_product for update;
  v_old := coalesce(prod.cost_price, 0);
  if p_new_cost = v_old then
    return jsonb_build_object('changed', false, 'amount', 0, 'old_cost', v_old, 'new_cost', v_old, 'qty', coalesce(prod.qty_on_hand, 0));
  end if;

  if not staff_can_post(array['inventory.adjust'], false) then
    raise insufficient_privilege using message = 'Changing a cost price changes the value of stock in the books. It needs the stock adjustment permission (inventory.adjust).';
  end if;
  select * into strict actor from users u where u.is_active and
    (u.id = auth.uid() or lower(u.email) = lower(auth.jwt()->>'email')) order by (u.id = auth.uid()) desc limit 1;

  -- Only stock actually on the shelf is revalued. A negative quantity is treated as none.
  v_qty := greatest(coalesce(prod.qty_on_hand, 0), 0);
  v_delta := round((p_new_cost - v_old) * v_qty, 2);

  update products set cost_price = p_new_cost where id = prod.id;

  if v_delta <> 0 then
    select id into strict v_inv from accounts where code = '1110';
    select id into strict v_var from accounts where code = '6850';
    v_desc := 'Cost price change — ' || prod.name || ' — ' || trim(to_char(v_old, 'FM999G999G999G990D00')) || ' to '
           || trim(to_char(p_new_cost, 'FM999G999G999G990D00')) || ' x ' || v_qty || ' in stock'
           || coalesce(' — ' || nullif(btrim(p_reason), ''), '');
    insert into journals (ref, posting_date, description, journal_type, source_type, source_ref, posted_by, status)
    values ('JV-COST-' || prod.sku || '-' || substr(gen_random_uuid()::text, 1, 8),
            (now() at time zone 'Africa/Dar_es_Salaam')::date, v_desc,
            'stock_revaluation', 'cost_change', prod.sku, actor.full_name, 'posted')
    returning id into v_j;
    if v_delta > 0 then
      insert into journal_lines (journal_id, line_number, account_id, description, debit, credit, product_id) values
        (v_j, 1, v_inv, 'Inventory revalued up — ' || prod.name, v_delta, 0, prod.id),
        (v_j, 2, v_var, 'Cost price change — ' || prod.name, 0, v_delta, prod.id);
      perform update_account_balance(v_inv, v_delta, 0);
      perform update_account_balance(v_var, 0, v_delta);
    else
      insert into journal_lines (journal_id, line_number, account_id, description, debit, credit, product_id) values
        (v_j, 1, v_var, 'Cost price change — ' || prod.name, -v_delta, 0, prod.id),
        (v_j, 2, v_inv, 'Inventory revalued down — ' || prod.name, 0, -v_delta, prod.id);
      perform update_account_balance(v_var, -v_delta, 0);
      perform update_account_balance(v_inv, 0, -v_delta);
    end if;
  end if;

  return jsonb_build_object('changed', true, 'amount', v_delta, 'old_cost', v_old, 'new_cost', p_new_cost, 'qty', v_qty);
end $function$;

revoke all on function public.product_set_cost(uuid, numeric, text) from public, anon;
grant execute on function public.product_set_cost(uuid, numeric, text) to authenticated;
