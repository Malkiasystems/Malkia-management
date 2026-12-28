-- The similar-reference check in this trigger never fired (found 28 Dec 2026,
-- while fixing a duplicate receipt for Wema Eda Dodoma). payment_ref_fp is a
-- generated column, and a BEFORE trigger sees generated columns as NULL, so
-- the function always left at its first test. Only the exact-duplicate unique
-- index and the screen-side check were really guarding.
-- The fingerprint is now worked out here from payment_ref with the same
-- function the column uses. Checked against every posted voucher since the
-- guard launched (23 Sep 2026): no genuine pair would have been refused.
-- Already applied to the live database.
create or replace function public.vouchers_ref_guard()
returns trigger
language plpgsql
as $function$
declare
  hit record;
  acct record;
  v_fp text := public.ref_fingerprint(new.payment_ref);
begin
  if new.status <> 'posted' or v_fp is null
     or new.deposit_account_id is null or new.ref_guard_override then
    return new;
  end if;

  select ref_guard_mode, no_external_ref into acct
    from public.accounts where id = new.deposit_account_id;
  if acct.no_external_ref or acct.ref_guard_mode = 'off' then
    return new;
  end if;

  select v.ref, v.payment_ref, v.posting_date, v.total_amount into hit
    from public.vouchers v
   where v.deposit_account_id = new.deposit_account_id
     and v.status = 'posted'
     and v.payment_ref_fp is not null
     and v.id is distinct from new.id
     and v.posting_date >= new.posting_date - 60
     and v.posting_date <= new.posting_date + 60
     and length(v_fp) >= 6
     and public.levenshtein(v.payment_ref_fp, v_fp) <= 2
     and abs(v.total_amount - new.total_amount)
           <= greatest(new.total_amount, v.total_amount) * 0.01
   limit 1;

  if found then
    raise exception 'REF_GUARD: reference "%" is suspiciously similar to "%" on voucher % (% on %). If this is genuinely a different payment, a manager override with a reason is required.',
      new.payment_ref, hit.payment_ref, hit.ref, hit.total_amount, hit.posting_date;
  end if;
  return new;
end $function$;
