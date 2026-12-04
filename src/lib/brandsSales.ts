export type BrandsScope = 'all' | 'only' | 'exclude'

export const brandsScopeLabels = {
  all: 'Include Malkia Brands',
  only: 'Malkia Brands products only',
  exclude: 'Exclude Malkia Brands',
}

export interface BrandsReceipt {
  product_id: string
  receipt_date: string
  received_at: string
}

interface SaleLine {
  product_id: string | null
  total: number | null
  qty: number
  unit_price: number
  subtotal?: number | null
}

// Product attribution uses the recorded sale line value, including discounts.
// Receipts and settlement amounts belong to the original invoice as a whole.
export function scopeWholesaleSales<T extends {
  customers: { customer_type?: string | null } | null
  total_amount: number
  posting_date: string
  created_at: string
  posted_at?: string | null
  voucher_lines: SaleLine[]
}>(sales: T[], scope: BrandsScope, receipts: ReadonlyMap<string, BrandsReceipt> | null): T[] {
  if (scope === 'all') return sales
  if (!receipts) return []
  return sales.flatMap(sale => {
    if (sale.customers?.customer_type !== 'wholesale') return []
    const original = sale.voucher_lines || []
    if (!original.length) return scope === 'exclude' ? [sale] : []
    const lines = original.filter(line => {
      const receipt = line.product_id && receipts.get(line.product_id)
      const suppliedByBrands = !!receipt && (sale.posting_date > receipt.receipt_date ||
        (sale.posting_date === receipt.receipt_date && (sale.posted_at || sale.created_at) >= receipt.received_at))
      return scope === 'only' ? suppliedByBrands : !suppliedByBrands
    })
    if (!lines.length) return []
    if (lines.length === original.length) return [sale]
    const value = (line: SaleLine) => line.total ?? line.qty * line.unit_price
    return [{ ...sale, voucher_lines: lines,
      total_amount: lines.reduce((sum, line) => sum + value(line), 0),
      subtotal: lines.reduce((sum, line) => sum + (line.subtotal ?? value(line)), 0),
    }]
  })
}
