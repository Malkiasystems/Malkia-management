-- Read-only. The trial balance starts with the cutover opening journals;
-- the party statements retain entries from before that date.
with control_lines as (
  select case when a.code in ('1050','1051') then 'AR' else 'AP' end side,
    coalesce(nullif(j.source_ref,''),j.ref) document_ref, j.source_type,
    case when a.code in ('1050','1051') then l.debit-l.credit else l.credit-l.debit end movement
  from journal_lines l join journals j on j.id=l.journal_id join accounts a on a.id=l.account_id
  where a.code in ('1050','1051','2010','2011') and j.status='posted'
    and j.posting_date between public.ledger_cutover_date() and current_date
), control_totals as (
  select side,document_ref,string_agg(distinct source_type,', ') source,sum(movement) balance
  from control_lines group by side,document_ref
), statement_totals as (
  select 'AR' side,document_ref,sum(amount) balance from customer_ledger_entries
    where posting_date<=current_date group by document_ref
  union all
  select 'AP',document_ref,sum(amount_tzs) from vendor_ledger_entries
    where posting_date<=current_date group by document_ref
)
select side,document_ref,coalesce(c.source,'statement only') source,
  coalesce(c.balance,0) control_movement,coalesce(s.balance,0) statement_movement,
  coalesce(c.balance,0)-coalesce(s.balance,0) difference
from control_totals c full join statement_totals s using(side,document_ref)
where coalesce(c.balance,0)<>coalesce(s.balance,0)
order by side,abs(coalesce(c.balance,0)-coalesce(s.balance,0)) desc,document_ref;
