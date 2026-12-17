// Service lines of an invoice (e.g. Delivery) are stored apart from product
// lines, in voucher_service_lines, so that nothing that reads product lines for
// stock, cost or margin ever meets a line without a product.
//
// Screens that PRINT or SHOW an invoice need both. They add
// SERVICE_LINES_SELECT to their vouchers query and pass the row through
// withServiceLines(), which appends the services after the product lines in
// the shape the invoice template already understands (no product, name in
// `description`).

export const SERVICE_LINES_SELECT = 'voucher_service_lines (id, line_number, qty, unit_price, total, description)'

export function withServiceLines<T>(voucher: T): T {
  const v = voucher as any
  if (!v) return voucher
  const svc: any[] = Array.isArray(v.voucher_service_lines) ? v.voucher_service_lines : []
  if (svc.length === 0) return voucher
  const extra = [...svc]
    .sort((a, b) => (a.line_number || 0) - (b.line_number || 0))
    .map(l => ({
      id: 'svc-' + l.id, product_id: null, qty: l.qty, unit_price: l.unit_price, unit_cost: 0,
      subtotal: l.total, total: l.total, discount_pct: 0, description: l.description,
      products: null, is_service: true,
    }))
  return { ...v, voucher_lines: [...(Array.isArray(v.voucher_lines) ? v.voucher_lines : []), ...extra] }
}

// Same, but changes the row it is given. For loaders that keep one variable.
export function addServiceLines(voucher: any): void {
  if (!voucher) return
  voucher.voucher_lines = (withServiceLines(voucher) as any).voucher_lines
}

// Sales reports count what Malkia sold. Money a customer owes for a
// pass-through service (Delivery, held in the float) is on the invoice and on
// their statement, but it is not a sale. On a sales invoice that amount is kept
// in vouchers.delivery_fee; this takes it off total_amount for reporting, and
// drops an invoice that carried nothing but such a service.
// Cash sales are left exactly as they were.
export function salesOnly<T>(rows: T[] | null | undefined): T[] {
  const out: any[] = []
  for (const v of ((rows || []) as any[])) {
    const fee = v?.type === 'sales_invoice' ? (Number(v.delivery_fee) || 0) : 0
    if (fee <= 0) { out.push(v); continue }
    const net = Math.max(0, (Number(v.total_amount) || 0) - fee)
    if (net <= 0) continue
    out.push({ ...v, total_amount: net })
  }
  return out as T[]
}
