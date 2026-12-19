-- Changing a POSTED cash sale now needs the "Edit Sales" permission
-- (sales.edit). Before, anyone who could make a sale (sales.create) could open
-- a posted sale from the Day Book and rewrite its items, amounts and payment.
-- A sale that is not posted yet keeps the old rule (sales.create).
-- Super admins pass, as with every permission.
do $m$
declare d text;
begin
  d := pg_get_functiondef('public.post_stock_voucher'::regproc);
  if position($q$array['sales.edit']$q$ in d) = 0 then
    execute public._replace_once(d, $q$when kind in ('sales_return','cash_sale_edit') then array['sales.create']$q$,
      $q$when kind='cash_sale_edit' then case when exists(select 1 from vouchers where id=doc_id and status='posted') then array['sales.edit'] else array['sales.create'] end
    when kind='sales_return' then array['sales.create']$q$, 'psv');
  end if;
end $m$;
