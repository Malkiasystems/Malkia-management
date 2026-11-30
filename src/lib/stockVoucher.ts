import { supabase } from './supabase'
import type { LedgerEntryInput } from './itemLedger'

type Fields = Record<string, unknown>
type InsertTable = 'journals' | 'journal_lines' | 'vouchers' | 'voucher_lines' | 'iu_loans' | 'vendor_ledger_entries' | 'customer_ledger_entries'
type UpdateTable = 'vouchers' | 'journals' | 'customers' | 'stock_count_lines' | 'stock_counts' | 'iu_loans' | 'import_order_lines' | 'import_shipment_lines'
type PostingKind = 'purchase' | 'grn' | 'purchase_return' | 'sales_return' | 'credit_note' | 'internal_use' | 'stock_adjustment' | 'kit_assembly' | 'opening_stock' | 'stock_count' | 'internal_use_return' | 'import_receive' | 'cash_sale_edit'

/** Build one voucher locally. Only commit() writes to the database. */
export class StockVoucher {
  private readonly operations: Fields[] = []
  private readonly movements: Fields[] = []
  constructor(private readonly kind: PostingKind, private readonly context: Fields = {}) {}

  insert(table: InsertTable, input: Fields | Fields[]) {
    const rows = (Array.isArray(input) ? input : [input]).map(row => ({ ...row, id: crypto.randomUUID() }))
    for (const row of rows) this.operations.push({ table, row })
    return rows[0]
  }

  update(table: UpdateTable, id: string, row: Fields, expected: Fields = {}) {
    this.operations.push({ table, id, row, expected })
  }

  move(line: LedgerEntryInput) {
    const { location, ...fields } = line
    this.movements.push({ ...fields, location_id: location?.id ?? fields.location_id })
  }

  journal(input: { p_ref: string; p_posting_date: string; p_description: string; p_journal_type: string; p_source_type: string; p_source_ref: string; p_posted_by: string; p_branch?: string | null; p_lines: Fields[] }) {
    const journal = this.insert('journals', { ref: input.p_ref, posting_date: input.p_posting_date,
      description: input.p_description, journal_type: input.p_journal_type, source_type: input.p_source_type,
      source_ref: input.p_source_ref, posted_by: input.p_posted_by, status: 'posted' })
    this.insert('journal_lines', input.p_lines.map((line, i) => ({ ...line, journal_id: journal.id, line_number: i + 1 })))
  }

  async commit() {
    const { error } = await supabase.rpc('post_stock_voucher', { p: { kind: this.kind, context: this.context,
      operations: this.operations, movements: this.movements } })
    if (error) throw new Error(error.message)
  }
}
