-- Staff fixtures and JWT claims live only for this transaction.
begin;
create temporary table qa_roles(email text,grants text[],workspace text) on commit drop;
insert into qa_roles values ('cashier',array['sales.create'],'full'),
  ('accountant',array['accounting.create'],'full'),('reader',array['reports.view'],'full'),
  ('financial',array['reports.financials'],'full'),('receiver',array['accounting.receipt'],'full'),
  ('stock',array['inventory.grn','sales.create','reports.financials'],'stock'),
  ('many',array(select 'qa.'||i from generate_series(1,40) i),'full');
insert into users(id,email,full_name,is_active,permissions,workspace_role)
  select gen_random_uuid(),email||'@voucher.example.invalid','Permission check',true,grants,workspace from qa_roles;
grant select on qa_roles to authenticated;
set local role authenticated;
do $test$
declare u record;
begin
  for u in select * from qa_roles loop
    perform set_config('request.jwt.claims',jsonb_build_object('sub',gen_random_uuid(),'email',u.email||'@voucher.example.invalid','role','authenticated')::text,true);
    if staff_can_post(array['sales.create'])<>(u.email='cashier') or staff_can_post(array['accounting.create'])<>(u.email='accountant')
      or staff_can_post(array['accounting.receipt'])<>(u.email='receiver') or staff_can_post(array['reports.view'])<>(u.email='reader')
      or staff_can_post(array['reports.financials'])<>(u.email='financial') or staff_can_post(array['inventory.grn'],true)<>(u.email='stock') then
      raise exception 'Unexpected access for %',u.email; end if;
    if u.email<>'financial' then
      begin perform * from get_trial_balance(current_date); raise exception 'Unauthorized financial report';
      exception when insufficient_privilege then null; end;
    else perform * from get_trial_balance(current_date); end if;
    if u.email in ('reader','many','stock') then
      begin perform post_cash_sale('{}'); raise exception 'Unauthorized sale'; exception when insufficient_privilege then null; end;
      begin perform post_sales_invoice('{}'); raise exception 'Unauthorized invoice'; exception when insufficient_privilege then null; end;
      begin perform post_trade_voucher('{"kind":"cash_receipt"}'); raise exception 'Unauthorized receipt'; exception when insufficient_privilege then null; end;
      begin perform apply_trade_credit('AP',null,null,null,1,gen_random_uuid()); raise exception 'Unauthorized settlement'; exception when insufficient_privilege then null; end;
    end if;
  end loop;
end $test$;
rollback;
