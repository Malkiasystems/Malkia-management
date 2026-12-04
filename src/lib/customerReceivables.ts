import { supabase } from './supabase'

export const receivablesDate = () =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Africa/Dar_es_Salaam' }).format(new Date())

interface LedgerRow {
  id: string
  customer_id: string
  customers: { name: string; whatsapp: string | null } | null
  document_ref: string
  document_type: string
  posting_date: string
  due_date: string | null
  amount: number
  remaining_amount: number
}

export async function loadOpenReceivables(asAt: string, signal?: AbortSignal) {
  const pageSize = 500
  const asAtMs = Date.parse(asAt + 'T00:00:00Z')
  const rows: LedgerRow[] = []
  for (let offset = 0; ; offset += pageSize) {
    const page = supabase.from('customer_ledger_entries')
      .select('id, customer_id, document_ref, document_type, posting_date, due_date, amount, remaining_amount, customers(name, whatsapp)')
      .eq('is_open', true).neq('remaining_amount', 0).lte('posting_date', asAt)
      .order('posting_date').order('id').range(offset, offset + pageSize - 1)
    if (signal) page.abortSignal(signal)
    const { data, error } = await page
    if (error) throw new Error(error.message)
    rows.push(...((data ?? []) as unknown as LedgerRow[]))
    if (!data || data.length < pageSize) break
  }
  return rows.map(({ customers, ...row }) => {
    const due = row.due_date ?? row.posting_date
    return {
      ...row,
      customer_name: customers?.name || 'Unknown',
      whatsapp: customers?.whatsapp || '—',
      due_date: due,
      amount: Number(row.amount),
      remaining_amount: Number(row.remaining_amount),
      days_overdue: (asAtMs - Date.parse(due + 'T00:00:00Z')) / 86_400_000,
    }
  })
}

export type OpenReceivable = Awaited<ReturnType<typeof loadOpenReceivables>>[number]

export function summarizeReceivables(items: OpenReceivable[]) {
  const customers = new Map<string, {
    customer_id: string; customer_name: string; cents: number; days_overdue: number
  }>()
  let netCents = 0
  let creditCents = 0
  for (const item of items) {
    const cents = Math.round(item.remaining_amount * 100)
    netCents += cents
    creditCents -= Math.min(cents, 0)
    let customer = customers.get(item.customer_id)
    if (!customer) {
      customer = { customer_id: item.customer_id, customer_name: item.customer_name, cents: 0, days_overdue: 0 }
      customers.set(item.customer_id, customer)
    }
    customer.cents += cents
    if (cents > 0) customer.days_overdue = Math.max(customer.days_overdue, item.days_overdue)
  }
  const balances = [...customers.values()]
  return {
    net: netCents / 100,
    credits: creditCents / 100,
    creditBalances: balances.reduce((total, customer) => total - Math.min(customer.cents, 0), 0) / 100,
    debtors: balances.filter(customer => customer.cents > 0)
      .sort((a, b) => b.cents - a.cents || a.customer_id.localeCompare(b.customer_id))
      .map(({ cents, ...customer }) => ({ ...customer, remaining: cents / 100 })),
  }
}
