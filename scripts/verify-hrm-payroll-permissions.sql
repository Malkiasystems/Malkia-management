-- Synthetic role checks against migration 114. The transaction always rolls back.
begin;
insert into public.users(id,email,full_name,is_active,permissions)
values ('f2736a21-5ce4-4326-966c-000000000001','malkia-rls-1@example.invalid','Fixture Employee One',true,array['hrm.view_own']),
       ('f2736a21-5ce4-4326-966c-000000000002','malkia-rls-2@example.invalid','Fixture Employee Two',true,array['hrm.view_own']),
       ('f2736a21-5ce4-4326-966c-000000000003','malkia-rls-3@example.invalid','Fixture Recruiter',true,array['hrm.recruit']),
       ('f2736a21-5ce4-4326-966c-000000000004','malkia-rls-4@example.invalid','Fixture Finance',true,array['accounting.view','reports.financials']),
       ('f2736a21-5ce4-4326-966c-000000000005','malkia-rls-5@example.invalid','Fixture HR',true,array['hrm.confidential']),
       ('f2736a21-5ce4-4326-966c-000000000006','malkia-rls-6@example.invalid','Fixture Shared Inbox',true,array['crm.inbox','crm.inbox.staff']);
insert into public.hrm_employees(id,emp_code,full_name,email,gross_salary)
values ('f2736a21-5ce4-4326-966c-000000000011','FIXTURE-E1','Fixture Employee One','malkia-rls-1@example.invalid',300000),
       ('f2736a21-5ce4-4326-966c-000000000012','FIXTURE-E2','Fixture Employee Two','malkia-rls-2@example.invalid',350000);
insert into public.hrm_kpi_assignments(id,employee_id,period,status)
values ('f2736a21-5ce4-4326-966c-000000000021','f2736a21-5ce4-4326-966c-000000000011','2098-11','draft'),
       ('f2736a21-5ce4-4326-966c-000000000022','f2736a21-5ce4-4326-966c-000000000012','2098-11','draft');
insert into public.hrm_kpi_assignment_lines(assignment_id,kra,kpi)
values ('f2736a21-5ce4-4326-966c-000000000021','Fixture','Fixture'),
       ('f2736a21-5ce4-4326-966c-000000000022','Fixture','Fixture');
insert into public.hrm_letters(employee_id,letter_type,issued_date)
values ('f2736a21-5ce4-4326-966c-000000000012','Fixture',current_date);
insert into public.hrm_salary_advances(id,employee_id,amount,remaining,monthly_deduction)
values ('f2736a21-5ce4-4326-966c-000000000032','f2736a21-5ce4-4326-966c-000000000012',100,100,10);
insert into public.wa_contacts(phone,name) values ('+255000003911','Fixture WhatsApp');
select set_config('test.hrm_cash',(select id::text from public.accounts
  where is_active and type='asset' and category='Cash & Bank' and balance >= 1 order by code limit 1),true);
set local role service_role;
select set_config('request.jwt.claims','{"role":"service_role"}',true);
insert into public.wa_messages(id,phone,direction,purpose,body,media_type,media_url,media_path)
values ('f2736a21-5ce4-4326-966c-000000000041','+255000003911','out','payslip','Private caption','document','https://example.invalid/storage/v1/object/sign/payslips/f.pdf?token=fixture','payslips/f.pdf'),
       ('f2736a21-5ce4-4326-966c-000000000042','+255000003911','out','receipt','Ordinary receipt (payslip query)','document','https://example.invalid/receipt/f.pdf','receipt/f.pdf');
update public.wa_messages set status='sent',twilio_sid='SM_FIXTURE',error='Provider rejected https://example.invalid/storage/v1/object/sign/payslips/f.pdf?token=fixture'
where id='f2736a21-5ce4-4326-966c-000000000041';
reset role;

set local role authenticated;
select set_config('request.jwt.claims','{"sub":"f2736a21-5ce4-4326-966c-000000000001","email":"malkia-rls-1@example.invalid","role":"authenticated"}',true);
do $test$
declare kiosk jsonb;
begin
  if (select count(*) from public.hrm_employees where emp_code like 'FIXTURE-E%') <> 1
     or not exists (select from public.hrm_employees where emp_code='FIXTURE-E1' and gross_salary=300000)
     or exists (select from public.hrm_salary_advances where id='f2736a21-5ce4-4326-966c-000000000032')
     or exists (select from public.hrm_letters where employee_id='f2736a21-5ce4-4326-966c-000000000012')
     or exists (select from public.hrm_kpi_assignment_lines where assignment_id='f2736a21-5ce4-4326-966c-000000000022')
     or exists (select from public.system_settings where key='attendance_kiosk')
  then raise exception 'employee 1 self-service or isolation'; end if;
  insert into public.hrm_leave_requests(employee_id,start_date,end_date,days,status)
    values ('f2736a21-5ce4-4326-966c-000000000011','2098-11-01','2098-11-02',2,'pending');
  begin
    insert into public.hrm_leave_requests(employee_id,start_date,end_date,days,status)
      values ('f2736a21-5ce4-4326-966c-000000000012','2098-11-01','2098-11-02',2,'pending');
    raise exception 'another employee leave was allowed';
  exception when insufficient_privilege then null; end;
  update public.hrm_leave_requests set status='approved' where start_date='2098-11-01';
  if found then raise exception 'self leave approval was allowed'; end if;
  insert into public.hrm_attendance(employee_id,date,clock_in,entry_type,status)
    values ('f2736a21-5ce4-4326-966c-000000000011',(now() at time zone 'Africa/Dar_es_Salaam')::date,'08:00','office','present');
  update public.hrm_attendance set clock_out='13:00',hours=5 where employee_id='f2736a21-5ce4-4326-966c-000000000011';
  if not found then raise exception 'clock-out failed'; end if;
  update public.hrm_kpi_assignment_lines set self_actual=8 where assignment_id='f2736a21-5ce4-4326-966c-000000000021';
  if not found then raise exception 'own KPI editing failed'; end if;
  begin
    update public.hrm_kpi_assignments set final_prp=999 where id='f2736a21-5ce4-4326-966c-000000000021';
    raise exception 'employee KPI manager field update was allowed';
  exception when insufficient_privilege then null; end;
  update public.hrm_kpi_assignments set status='self_rated',employee_notes='Submitted' where id='f2736a21-5ce4-4326-966c-000000000021';
  if not found then raise exception 'KPI submission failed'; end if;
  update public.hrm_kpi_assignment_lines set self_actual=7 where assignment_id='f2736a21-5ce4-4326-966c-000000000021';
  if found then raise exception 'editing a submitted scorecard was allowed'; end if;
  begin
    perform public.attendance_kiosk_code();
    raise exception 'employee could access the company kiosk screen';
  exception when insufficient_privilege then null; end;
  begin
    perform public.attendance_punch('f2736a21-5ce4-4326-966c-000000000002','fixture-device','invalid');
    raise exception 'attendance accepted another staff identity';
  exception when insufficient_privilege then null; end;
  kiosk := public.attendance_punch('f2736a21-5ce4-4326-966c-000000000001','fixture-device','invalid','f2736a21-5ce4-4326-966c-000000000011');
  if kiosk->>'ok' is distinct from 'false'
     or exists (select from public.hrm_employees where emp_code='FIXTURE-E1' and user_id is not null)
  then raise exception 'invalid kiosk code could change employee linkage'; end if;
end
$test$;

select set_config('request.jwt.claims','{"sub":"f2736a21-5ce4-4326-966c-000000000002","email":"malkia-rls-2@example.invalid","role":"authenticated"}',true);
do $test$
begin
  if not exists (select from public.hrm_salary_advances where id='f2736a21-5ce4-4326-966c-000000000032')
     or not exists (select from public.hrm_letters where employee_id='f2736a21-5ce4-4326-966c-000000000012')
     or exists (select from public.hrm_leave_requests where start_date='2098-11-01')
     or exists (select from public.hrm_attendance where employee_id='f2736a21-5ce4-4326-966c-000000000011')
  then raise exception 'employee 2 own data or cross-employee isolation'; end if;
end
$test$;

select set_config('request.jwt.claims','{"sub":"f2736a21-5ce4-4326-966c-000000000003","email":"malkia-rls-3@example.invalid","role":"authenticated"}',true);
do $test$
declare opening uuid;
begin
  insert into public.hrm_job_openings(title) values ('Fixture opening') returning id into opening;
  insert into public.hrm_applicants(full_name,job_opening_id) values ('Fixture Applicant',opening);
  update public.hrm_applicants set stage='rejected' where job_opening_id=opening;
  if not found or exists (select from public.hrm_employees where emp_code like 'FIXTURE-E%')
     or exists (select from public.hrm_kpi_assignments where period='2098-11')
  then raise exception 'recruiter access mismatch'; end if;
end
$test$;

select set_config('request.jwt.claims','{"sub":"f2736a21-5ce4-4326-966c-000000000005","email":"malkia-rls-5@example.invalid","role":"authenticated"}',true);
do $test$
declare advance_id uuid := 'f2736a21-5ce4-4326-966c-000000000031'; result text; jid uuid;
begin
  update public.hrm_leave_requests set status='approved' where start_date='2098-11-01';
  if not found or not exists (select from public.hrm_applicants where full_name='Fixture Applicant')
     or not exists (select from public.hrm_attendance where employee_id='f2736a21-5ce4-4326-966c-000000000011')
  then raise exception 'company HR access mismatch'; end if;
  if coalesce(public.attendance_kiosk_code()->>'code','') !~ '^[0-9]{6}$' then
    raise exception 'company HR could not open the kiosk';
  end if;
  result := public.issue_hrm_advance(advance_id,'f2736a21-5ce4-4326-966c-000000000011',
    current_setting('test.hrm_cash')::uuid,'2098-11-01',1,1,'Fixture private note');
  select journal_id into strict jid from public.vouchers where ref=result and notes='Fixture private note';
  perform set_config('test.hrm_advance_journal',jid::text,true);
  if not exists (select from public.hrm_salary_advances where id=advance_id and amount=1)
     or (select sum(debit) from public.journal_lines where journal_id=jid) is distinct from 1::numeric
     or (select sum(credit) from public.journal_lines where journal_id=jid) is distinct from 1::numeric
     or not exists (select from public.wa_messages where id='f2736a21-5ce4-4326-966c-000000000041'
       and body='Salary slip sent' and media_url is null and media_path is null and status='sent'
       and twilio_sid='SM_FIXTURE' and error='WhatsApp provider rejected the payslip')
  then raise exception 'advance accounting or HR delivery tracking mismatch'; end if;
end
$test$;

select set_config('request.jwt.claims','{"sub":"f2736a21-5ce4-4326-966c-000000000004","email":"malkia-rls-4@example.invalid","role":"authenticated"}',true);
do $test$
declare jid uuid := current_setting('test.hrm_advance_journal')::uuid;
begin
  if exists (select from public.hrm_salary_advances where id='f2736a21-5ce4-4326-966c-000000000031')
     or exists (select from public.journals where id=jid)
     or exists (select from public.journal_lines where journal_id=jid)
     or exists (select from public.vouchers where journal_id=jid)
     or not exists (select from public.posted_bank_statement_lines where posting_date='2098-11-01'
       and account_id=current_setting('test.hrm_cash')::uuid and credit=1 and description='Salary advance' and voucher_ref is null)
     or not exists (select from public.account_period_totals('2098-11-01','2098-11-01',null)
       where account_id=current_setting('test.hrm_cash')::uuid and credit=1)
  then raise exception 'Finance sees private rows or misses accounting totals'; end if;
  perform 1 from public.get_trial_balance('2098-11-01');
end
$test$;

select set_config('request.jwt.claims','{"sub":"f2736a21-5ce4-4326-966c-000000000006","email":"malkia-rls-6@example.invalid","role":"authenticated"}',true);
do $test$
begin
  if not exists (select from public.wa_messages where id='f2736a21-5ce4-4326-966c-000000000041' and media_url is null and body='Salary slip sent')
     or not exists (select from public.wa_messages_list('+255000003911') where id='f2736a21-5ce4-4326-966c-000000000041' and media_url is null and body='Salary slip sent')
     or not exists (select from public.wa_inbox_threads(array['+255000003911']) where id='f2736a21-5ce4-4326-966c-000000000042' and media_url='https://example.invalid/receipt/f.pdf')
     or exists (select from public.posted_bank_statement_lines where posting_date='2098-11-01')
     or exists (select from public.account_period_totals('2098-11-01','2098-11-01',null))
  then raise exception 'shared inbox redaction or bank isolation mismatch'; end if;
end
$test$;
reset role;
rollback;
