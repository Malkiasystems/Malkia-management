-- Sales invoice: receiver phone for the dispatcher. Applied to the live
-- database on 15 Dec 2026, BEFORE the code that sends it.
--
-- Additive: one new nullable column, and post_sales_invoice() stores it next
-- to delivery_address. The function is patched by exact text replacement of
-- its single INSERT column list and value, so the rest of it is byte-for-byte
-- what was already live. The block refuses to run if the function is not in
-- the expected shape, and does nothing if it was already patched.

alter table public.vouchers add column if not exists delivery_phone text;
comment on column public.vouchers.delivery_phone is 'Phone of the person receiving the delivery, for the dispatcher. Printed on the invoice.';

do $mig$
declare d text; a text := 'po_reference, delivery_address)'; b text := $s$nullif(btrim(coalesce(p->>'delivery_address', '')), ''))$s$;
begin
  d := pg_get_functiondef('public.post_sales_invoice(jsonb)'::regprocedure);
  if position('delivery_phone' in d) > 0 then return; end if;
  if (length(d) - length(replace(d, a, ''))) / length(a) <> 1 or (length(d) - length(replace(d, b, ''))) / length(b) <> 1 then
    raise exception 'post_sales_invoice is not in the expected shape; nothing changed.';
  end if;
  d := replace(d, a, 'po_reference, delivery_address, delivery_phone)');
  d := replace(d, b, $s$nullif(btrim(coalesce(p->>'delivery_address', '')), ''), nullif(btrim(coalesce(p->>'delivery_phone', '')), ''))$s$);
  execute d;
end $mig$;
