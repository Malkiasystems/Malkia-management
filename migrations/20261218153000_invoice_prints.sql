-- Invoice print tracking (18 Dec 2026).
-- Record of every time an invoice is sent to the printer from MalkiaOS, so a
-- reprint can be marked as a copy and staff can see who printed before them.
-- Rows are written only through invoice_print_log(); staff can read them.
create table if not exists public.invoice_prints (
  id uuid primary key default gen_random_uuid(),
  voucher_ref text not null,
  voucher_id uuid references public.vouchers(id) on delete cascade,
  copy_no int not null check (copy_no >= 1),
  printed_by uuid,
  printed_by_name text not null,
  created_at timestamptz not null default now()
);
create index if not exists invoice_prints_ref_idx on public.invoice_prints (voucher_ref, copy_no);
alter table public.invoice_prints enable row level security;
create policy invoice_prints_staff_read on public.invoice_prints for select to authenticated using ((select public.is_staff()));
revoke all on public.invoice_prints from anon, public;
revoke insert, update, delete, truncate on public.invoice_prints from authenticated;
grant select on public.invoice_prints to authenticated;

CREATE OR REPLACE FUNCTION public.invoice_print_log(p_ref text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v record; v_name text; v_no int;
begin
  perform public.assert_staff_caller();
  if not public.is_staff() then raise exception 'Staff only.' using errcode = '42501'; end if;
  select id, ref into v from vouchers where ref = btrim(p_ref) order by created_at desc limit 1;
  if not found then raise exception 'Invoice % not found.', p_ref; end if;
  select u.full_name into v_name from users u
   where u.is_active and (u.id = auth.uid() or lower(u.email) = lower(auth.jwt() ->> 'email')) limit 1;
  perform pg_advisory_xact_lock(hashtextextended('invoice-print:' || v.ref, 0));
  select coalesce(max(copy_no), 0) + 1 into v_no from invoice_prints where voucher_ref = v.ref;
  insert into invoice_prints (voucher_ref, voucher_id, copy_no, printed_by, printed_by_name)
  values (v.ref, v.id, v_no, auth.uid(), coalesce(nullif(btrim(v_name), ''), 'Staff'));
  return jsonb_build_object('copy_no', v_no, 'by', coalesce(nullif(btrim(v_name), ''), 'Staff'));
end $function$
;

CREATE OR REPLACE FUNCTION public.invoice_print_info(p_ref text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v_name text;
begin
  perform public.assert_staff_caller();
  if not public.is_staff() then raise exception 'Staff only.' using errcode = '42501'; end if;
  select u.full_name into v_name from users u
   where u.is_active and (u.id = auth.uid() or lower(u.email) = lower(auth.jwt() ->> 'email')) limit 1;
  return jsonb_build_object(
    'me', coalesce(nullif(btrim(v_name), ''), 'Staff'),
    'prints', (select count(*) from invoice_prints where voucher_ref = btrim(p_ref)),
    'history', coalesce((select jsonb_agg(jsonb_build_object('copy_no', copy_no, 'by', printed_by_name, 'at', created_at) order by copy_no)
                 from invoice_prints where voucher_ref = btrim(p_ref)), '[]'::jsonb));
end $function$
;

revoke all on function public.invoice_print_log(text) from public, anon;
revoke all on function public.invoice_print_info(text) from public, anon;
grant execute on function public.invoice_print_log(text), public.invoice_print_info(text) to authenticated;
notify pgrst, 'reload schema';
