// ============================================================================
// dueDate.ts — when a credit invoice falls due
//
// One rule, used by the sales invoice form: due date = invoice date + the
// customer's credit days, as set on the customer page. A customer with no
// credit days (COD) is due on the invoice date itself (decided 15 Dec 2026):
// with no due date at all, the customer statement never showed an unpaid COD
// invoice as overdue while the ageing report did.
//
// The form used to work this out once, at the moment a customer was picked,
// and only when the customer had credit days. The result then stuck: changing
// the invoice date, switching to a COD customer, or restoring a saved draft
// kept the old date. Invoices were posted with due dates from another
// customer, a day short, and in one case 11 months before the invoice date.
// ============================================================================

interface CreditTerms { credit_days?: number | null; payment_terms?: string | null }

/** Credit days for a customer: the customer page's figure, else read from the
 *  terms label (NET14 -> 14). COD or unknown is 0. */
export function creditDaysOf(c: CreditTerms | null | undefined): number {
  if (!c) return 0
  const d = Number(c.credit_days)
  if (Number.isFinite(d) && d > 0) return Math.floor(d)
  const m = String(c.payment_terms || '').match(/(\d+)/)
  const n = m ? parseInt(m[1], 10) : 0
  return n > 0 ? n : 0
}

/** YYYY-MM-DD + days, in calendar days. No credit days (COD) gives the
 *  invoice date itself. '' only when the invoice date is not a real date. */
export function invoiceDueDate(invoiceDate: string, days: number): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate || '')) return ''
  if (!(days > 0)) return invoiceDate
  const [y, m, d] = invoiceDate.split('-').map(Number)
  const dt = new Date(y, m - 1, d + Math.floor(days))
  if (Number.isNaN(dt.getTime())) return ''
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`
}
