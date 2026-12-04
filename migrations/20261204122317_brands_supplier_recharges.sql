-- A Brands recharge is a supplier settlement in Maternity's books. Its voucher
-- carries a Brands expense classification for investor reporting.
alter table public.suppliers add column is_brands_intercompany boolean not null default false;
create unique index one_brands_intercompany_supplier on public.suppliers(is_brands_intercompany)
  where is_brands_intercompany;
update public.suppliers set is_brands_intercompany=true
where is_active and lower(trim(name))='malkia brands ltd';

create function public.post_brands_supplier_recharge(p jsonb) returns jsonb
language plpgsql security invoker set search_path=public,pg_temp as $$
declare
  category text;
  recipient text := nullif(trim(p->>'brands_payee'),'');
  narration text := nullif(trim(p->>'notes'),'');
  pending uuid := (p->>'pending_id')::uuid;
  result jsonb;
  journal uuid;
  entry_description text;
begin
  perform assert_staff_caller();
  if p->>'kind' is distinct from 'cash_payment' or p->>'payee_type' is distinct from 'supplier'
    or recipient is null or narration is null then
    raise exception 'Enter the actual payee and a narration for the Brands expense.';
  end if;
  perform 1 from suppliers where id=(p->>'party_id')::uuid and is_active and is_brands_intercompany for share;
  if not found then raise exception 'Select the configured Malkia Brands supplier.'; end if;
  select name into strict category from accounts where id=(p->>'brands_category_id')::uuid
    and is_active and type='expense' and allow_direct_posting is not false;
  if pending is not null and not exists (
    select from approval_requests a where a.id=(p->>'request_id')::uuid and a.reference_id=pending
      and a.payload->>'brandsCategoryId'=p->>'brands_category_id' and a.payload->>'brandsPayee'=recipient
      and trim(a.payload->'form'->>'notes')=narration and a.status='approved'
  ) then raise exception 'The recharge differs from the approved expense.'; end if;

  -- Shared transaction and idempotency key cover cash, AP, bill allocation and reporting.
  result := post_trade_voucher(p);
  entry_description := 'Brands expense · '||category||' · '||recipient||' · '||narration;
  update vouchers set tags=array_append(array_remove(coalesce(tags,'{}'::text[]),'brands_recharge'),'brands_recharge'),
    expense_category=category, description=entry_description
    where id=(result->>'id')::uuid and status='posted' returning journal_id into strict journal;
  update vendor_ledger_entries set description=entry_description
    where journal_id=journal and supplier_id=(p->>'party_id')::uuid and document_type='payment';
  if not found then raise exception 'Brands supplier statement entry is missing.'; end if;
  return result;
end $$;
revoke all on function public.post_brands_supplier_recharge(jsonb) from public,anon;
grant execute on function public.post_brands_supplier_recharge(jsonb) to authenticated;

create function public.brands_recharge_report(p_from date,p_to date) returns jsonb
language plpgsql stable security invoker set search_path=public,pg_temp as $$
begin
  if not staff_can_post(array['reports.financials']) then
    raise insufficient_privilege using message='Financial reporting permission required.';
  end if;
  if p_from is null or p_to is null or p_from>p_to then raise exception 'Invalid reporting period.'; end if;
  return (select jsonb_build_object('amount',coalesce(sum(v.total_amount),0),'count',count(*),
    'refs',coalesce(jsonb_agg(v.ref),'[]'::jsonb))
    from vouchers v join suppliers s on s.id=v.supplier_id
    join journals j on j.id=v.journal_id
    where s.is_brands_intercompany and v.type='cash_payment' and v.status='posted' and j.status='posted'
      and v.tags @> array['brands_recharge'] and v.posting_date between p_from and p_to);
end $$;
revoke all on function public.brands_recharge_report(date,date) from public,anon;
grant execute on function public.brands_recharge_report(date,date) to authenticated;
