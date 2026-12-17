// ─── useInvoicePreview ─────────────────────────────────────────────────────
// Loads a full sales invoice (voucher + lines + products + customer) so it
// can be rendered by <MalkiaInvoice />.
//
// Extracted from SalesInvoicesList.openPreview() so the customer ledger can
// reuse exactly the same load path. One loader, one set of bugs.
//
// Lookup by REF, not by id: customer_ledger_entries stores document_ref
// ('SI-10-0130'), never a voucher UUID. Verified 1:1 against vouchers.ref.
//
// Schema notes (verified, not inferred):
//   vouchers.type          — NOT voucher_type
//   vouchers.ref           — text, resolves 1:1 from ledger document_ref
//   ledger document_type   'invoice' → vouchers.type 'sales_invoice'
// ───────────────────────────────────────────────────────────────────────────

import { useState, useEffect, useCallback } from 'react'
import { SERVICE_LINES_SELECT, addServiceLines } from './serviceLines'
import { localIso } from './utils'
import { supabase } from './supabase'
import { salespersonCodeFor } from './salespersonCode'

export const FALLBACK_INVOICE_SETTINGS = {
  company_name: 'Malkia Wellness Group Ltd', tagline: 'Reimagining Motherhood',
  address: 'Dar es Salaam, Tanzania', city: 'Dar es Salaam',
  phone: '+255 745 555999', email: 'support@malkia.co.tz', website: 'www.malkia.co.tz',
  tin: '174-205-078', vrn: '—', primary_color: '#85c2be',
  bank_name: 'NMB Bank', bank_account_name: 'Malkia Wellness Group Ltd',
  bank_account_number: '22510074972', bank_branch: 'Dar es Salaam Branch',
  // Second account (Joe, 5 Oct): same name, same branch — rendered as a
  // second compact row in the one payment card, not a second card.
  bank2_name: 'CRDB Bank', bank2_account_number: '015C874857300',
  show_bank_details: true, show_salesperson: true, show_vat_breakdown: true,
  show_outstanding_balance: true, show_payment_terms: true, show_notes: true,
  footer_note: 'Thank you for your business. Payment is due by the date shown above.',
  payment_note: 'Please quote the invoice number as payment reference.',
}

export function useInvoicePreview() {
  const [voucher, setVoucher] = useState<any>(null)
  const [settings, setSettings] = useState<any>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  // Template settings load once per mount. Failure is non-fatal — the
  // fallback above keeps the invoice renderable.
  useEffect(() => {
    supabase.from('system_settings').select('value').eq('key', 'invoice_template').single()
      .then(({ data }) => {
        if (!data?.value) return
        // value is a JSONB column: supabase returns an object already. Only
        // parse when it actually came back as a string. Parsing an object
        // throws, which previously got swallowed and left the placeholder
        // defaults (fake phone, blank TIN) on the printed invoice.
        try {
          const parsed = typeof data.value === 'string' ? JSON.parse(data.value) : data.value
          if (parsed && typeof parsed === 'object') setSettings(parsed)
        } catch { /* keep fallback */ }
      })
  }, [])

  const close = useCallback(() => { setVoucher(null); setError('') }, [])

  const openByRef = useCallback(async (ref: string) => {
    setLoading(true); setError('')

    const { data: v, error: vErr } = await supabase
      .from('vouchers')
      .select(`
        *,
        customers (id, name, company, contact_person, whatsapp, address, balance, credit_limit, credit_days, payment_terms, customer_number),
        voucher_lines (id, product_id, qty, unit_price, unit_cost, total, products (id, sku, name, category)),
        ${SERVICE_LINES_SELECT}
      `)
      .eq('ref', ref)
      .maybeSingle()

    if (vErr || !v) {
      setError(vErr?.message || `Invoice ${ref} could not be found.`)
      setLoading(false)
      return
    }
    addServiceLines(v)   // services (e.g. Delivery) print after the products

    // Resolve salesperson_id to the seller's name and house code, the same
    // way SalesInvoicesList does. This hook never did, so the template's
    // fallback chain (code, name, posted_by) reached posted_by and every
    // preview opened from Customers printed the person who TYPED the
    // invoice as the salesperson (found 22 Sep: SI-10-0300 sold by KS,
    // typed by Joe, printed "Joe Gembe"). The vouchers row stores an
    // hrm_employees id; the code is computed against the FULL roster so a
    // reprint carries the same code as the original. Resolution failure is
    // non-fatal: worse a blank line than a blocked preview, and the
    // template hides the line when nothing resolves... except posted_by,
    // which is exactly the wrong-name fallback, so it is cleared here
    // whenever a salesperson_id exists but could not be resolved.
    if (v.salesperson_id) {
      const { data: roster } = await supabase.from('hrm_staff_directory').select('id, emp_code, full_name')
      const sp = (roster || []).find(r => r.id === v.salesperson_id)
      if (sp?.full_name) {
        ;(v as any).salesperson = sp.full_name
        ;(v as any).salesperson_code = salespersonCodeFor(roster || [], sp.full_name)
      } else {
        // A seller was recorded but the roster lookup failed: never let the
        // template print the typist instead.
        ;(v as any).posted_by = undefined
      }
    }

    // What is still owed on THIS invoice specifically — not the customer's
    // whole balance. Read live rather than trusting the amount at posting.
    const { data: led } = await supabase
      .from('customer_ledger_entries')
      .select('remaining_amount, is_open')
      .eq('document_ref', ref)
      .eq('document_type', 'invoice')
      .maybeSingle()

    const remaining = led?.remaining_amount ?? v.total_amount

    setVoucher({
      ...v,
      _viewMode: true,
      _invoiceRemaining: remaining,
      _invoicePaid: (v.total_amount || 0) - remaining,
      _statementDate: localIso(new Date()),
    })
    setLoading(false)
  }, [])

  return {
    voucher,
    // Merge, not either/or (5 Oct): a saved settings row used to shadow
    // the fallback completely, so any NEW default field (like the second
    // bank account) would never reach the template. DB values still win
    // for every key they actually carry.
    settings: { ...FALLBACK_INVOICE_SETTINGS, ...(settings || {}) },
    loading,
    error,
    openByRef,
    close,
  }
}
