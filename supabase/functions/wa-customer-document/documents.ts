export type Voucher = {
  id: string
  ref: string
  type: string
  posting_date: string
  total_amount: number
  payment_method: string | null
  payment_terms: string | null
  due_date: string | null
}
export type LedgerLine = { posting_date: string; document_ref: string; document_type: string; amount: number }
export const voucherTypes = ['sales_invoice', 'cash_receipt', 'cash_sale']
export const slots = ['receipt_pdf', 'invoice_pdf', 'invoice_thanks_pdf', 'invoice_part_pdf', 'statement_pdf']
export const money = (value: number) => Number(value).toLocaleString('en-US')
export function documentSlot(v: Voucher, remaining = Number(v.total_amount)) {
  if (v.type !== 'sales_invoice') return 'receipt_pdf'
  if (!(Number(v.total_amount) > 0)) return 'invoice_pdf'
  const paid = Number(v.total_amount) - remaining
  if (
    remaining <= 0.5 ||
    (paid <= 0.5 && ['COD', 'POD', 'CASH'].includes((v.payment_terms || '').trim().toUpperCase()))
  ) return 'invoice_thanks_pdf'
  return paid > 0.5 ? 'invoice_part_pdf' : 'invoice_pdf'
}
export function renderedBody(body: string, variables: Record<string, string>) {
  return body.replace(/\{\{\s*(\d+)\s*\}\}/g, (match, n) => variables[n] ?? match)
}
export function currentTemplate(
  t: { sid: string; created_at: string; resubmitted_at: string | null },
  changed: number,
) {
  return !!t.sid &&
    (!Number.isFinite(changed) || Date.parse(t.created_at) >= changed ||
      Date.parse(t.resubmitted_at || '') >= changed)
}
