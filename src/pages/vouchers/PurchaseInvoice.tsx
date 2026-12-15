import { useState, useEffect, useRef } from 'react'
import { supabase } from '../../lib/supabase'
import VoucherPage from '../../components/VoucherPage'
import { FG } from '../../components/FormHelpers'
import Toast from '../../components/Toast'
import DraftBanner from '../../components/DraftBanner'
import { nextRef } from '../../lib/refs'
import { today, tzs } from '../../lib/utils'
import { useVoucherDraft } from '../../lib/useVoucherDraft'
import type { Page } from '../../lib/types'
import { rememberToast } from '../../lib/postedNotice'

interface Props { onNav: (p: Page) => void }
interface DBSupplier { id: string; name: string; balance_tzs: number; currency: string }
interface DBProduct { id: string; name: string; sku: string; cost_price: number }
interface InvLine { productId: string; desc: string; qty: number; unitCost: number; amount: number }

export default function PurchaseInvoice({ onNav }: Props) {
  const [toast, setToast] = useState('')
  const [toastType, setToastType] = useState<'success' | 'error'>('success')
  const requestKey = useRef(crypto.randomUUID())
  const [posting, setPosting] = useState(false)
  const [suppliers, setSuppliers] = useState<DBSupplier[]>([])
  const [products, setProducts] = useState<DBProduct[]>([])
  const [lines, setLines] = useState<InvLine[]>([{ productId: '', desc: '', qty: 1, unitCost: 0, amount: 0 }])
  const [form, setForm] = useState({
    date: today(), dueDate: '', ref: '', supplier: '',
    supplierRef: '', poRef: '', grnRef: '', fxRate: '2540', notes: ''
  })
  const set = (k: string, v: string) => setForm(f => ({ ...f, [k]: v }))

  // ─── Draft persistence ─────────────────────────────────────────────────
  type PIDraft = { form: typeof form; lines: InvLine[]; requestId?: string }
  const {
    availableDraft, draftAgeMs,
    saveDraft, clearDraft, acknowledgeResume, discardDraft,
  } = useVoucherDraft<PIDraft>('purchase-invoice', false)

  const resumeDraft = () => {
    if (!availableDraft) return
    if (availableDraft.requestId) requestKey.current = availableDraft.requestId as typeof requestKey.current
    setForm(availableDraft.form)
    setLines(availableDraft.lines)
    acknowledgeResume()
  }

  useEffect(() => { loadSuppliers(); loadProducts(); loadNextRef() }, [])

  // Auto-save once the user types anything meaningful
  useEffect(() => {
    if (!form.ref) return
    const hasAnything =
      form.supplier.trim().length > 0 ||
      form.supplierRef.trim().length > 0 ||
      form.notes.trim().length > 0 ||
      lines.some(l => l.productId || l.desc || l.qty !== 1 || l.unitCost > 0)
    if (!hasAnything) return
    saveDraft({ form, lines, requestId: requestKey.current })
  }, [form, lines, saveDraft])

  const loadSuppliers = async () => {
    const { data } = await supabase.from('suppliers').select('id, name, balance_tzs, currency').eq('is_active', true).order('name')
    if (data) setSuppliers(data)
  }

  const loadProducts = async () => {
    const { data } = await supabase.from('products').select('id, name, sku, cost_price').eq('is_active', true).order('name')
    if (data) setProducts(data)
  }

  const loadNextRef = async () => {
    const ref = await nextRef('purchase_invoice')
    setForm(f => ({ ...f, ref }))
  }

  const updateLine = (i: number, field: keyof InvLine, val: string | number) => {
    const nl = [...lines]
    nl[i] = { ...nl[i], [field]: val as never }
    if (field === 'productId') {
      const p = products.find(p => p.id === val)
      if (p) { nl[i].desc = p.name; nl[i].unitCost = p.cost_price; nl[i].amount = nl[i].qty * p.cost_price }
    }
    if (field === 'qty' || field === 'unitCost') nl[i].amount = nl[i].qty * nl[i].unitCost
    setLines(nl)
  }

  const total = lines.reduce((s, l) => s + l.amount, 0)
  // No VAT on purchases — VAT is only on sales

  const showToast = (msg: string, type: 'success' | 'error' = 'success') => { rememberToast(msg, type); setToast(msg); setToastType(type) }

  const post = async () => {
    if (!form.supplierRef.trim() || !form.grnRef.trim()) { showToast('Enter the supplier invoice number and the posted GRN reference.', 'error'); return }
    if (!form.supplier) { showToast('Please select a supplier', 'error'); return }
    if (lines.every(l => !l.productId && !l.desc)) { showToast('Please add at least one line', 'error'); return }
    if (total <= 0) { showToast('Total amount must be greater than zero', 'error'); return }
    setPosting(true)

    try {
      const { data, error } = await supabase.rpc('post_trade_voucher', { p: {
        kind: 'purchase_invoice', request_id: requestKey.current, date: form.date, due_date: form.dueDate,
        party_id: form.supplier, amount: total, po_ref: form.poRef, supplier_ref: form.supplierRef.trim(), grn_ref: form.grnRef.trim(),
        notes: [form.supplierRef && `Supplier ref ${form.supplierRef}`, form.grnRef && `GRN ${form.grnRef}`, form.notes].filter(Boolean).join(' · '),
        lines: lines.filter(l => l.productId || l.desc || l.amount).map(l => ({
          product_id: l.productId || null, description: l.desc, qty: l.qty, cost: l.unitCost,
        })),
      } })
      if (error) throw error
      showToast(`${data.ref} posted · Supplier bill and journal recorded`)
      clearDraft()  // posted successfully
      onNav('vouchers')

    } catch (err: any) {
      showToast('' + (err.message || 'Something went wrong'), 'error')
    } finally {
      setPosting(false)
    }
  }

  return (
    <VoucherPage title="Purchase Invoice" icon="" subtitle="Match supplier invoice to GRN — clears 1121, creates AP entry" color="rgba(168,85,247,.12)"
      onPost={post} postLabel={posting ? 'Posting…' : 'Post Invoice'}
      journalNote="Dr GRN Interim (1121) · Cr supplier AP · Clears the GRN interim balance · Creates open AP entry">

      {availableDraft && draftAgeMs !== null && (
        <DraftBanner draftAgeMs={draftAgeMs} onResume={resumeDraft} onDiscard={discardDraft} />
      )}

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="form-row">
          <div>
            <div className="card-title" style={{ marginBottom: 14 }}>Invoice Details</div>
            <div className="form-row">
              <FG label="Invoice No" req><input className="form-input" value={form.ref} readOnly  /></FG>
              <FG label="Invoice Date" req><input type="date" className="form-input" value={form.date} onChange={e => set('date', e.target.value)} /></FG>
            </div>
            <div className="form-row">
              <FG label="Due Date"><input type="date" className="form-input" value={form.dueDate} onChange={e => set('dueDate', e.target.value)} /></FG>
              <FG label="FX Rate (TZS/USD)"><input className="form-input" value={form.fxRate} onChange={e => set('fxRate', e.target.value)} /></FG>
            </div>
            <div className="form-row">
              <FG label="Related PO Ref"><input className="form-input" placeholder="PO-0001" value={form.poRef} onChange={e => set('poRef', e.target.value)} /></FG>
              <FG label="Posted GRN reference" req><input className="form-input" placeholder="GRN-0001" value={form.grnRef} onChange={e => set('grnRef', e.target.value)} /></FG>
            </div>
          </div>
          <div>
            <div className="card-title" style={{ marginBottom: 14 }}>Supplier</div>
            <FG label="Supplier" req>
              <select className="form-input" value={form.supplier} onChange={e => set('supplier', e.target.value)}>
                <option value="">— Select supplier —</option>
                {suppliers.map(s => <option key={s.id} value={s.id}>{s.name} — Balance: TZS {(s.balance_tzs || 0).toLocaleString()}</option>)}
              </select>
            </FG>
            <FG label="Supplier Invoice Reference" req>
              <input className="form-input" placeholder="Supplier's own invoice number" value={form.supplierRef} onChange={e => set('supplierRef', e.target.value)} />
            </FG>
            <FG label="Notes">
              <textarea className="form-input" rows={2} style={{ resize: 'none' }} value={form.notes} onChange={e => set('notes', e.target.value)} />
            </FG>
          </div>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-title" style={{ marginBottom: 14 }}>Invoice Lines</div>
        <div className="table-wrap" style={{ marginBottom: 8 }}>
          <table>
            <thead><tr><th>Product</th><th>Description</th><th style={{ width: 80, textAlign: 'center' }}>Qty</th><th style={{ textAlign: 'right', width: 150 }}>Unit Cost (TZS)</th><th style={{ textAlign: 'right', width: 150 }}>Amount (TZS)</th><th style={{ width: 40 }}></th></tr></thead>
            <tbody>
              {lines.map((line, i) => (
                <tr key={i}>
                  <td>
                    <select className="form-input" style={{ fontSize: 12, padding: '6px 8px' }} value={line.productId} onChange={e => updateLine(i, 'productId', e.target.value)}>
                      <option value="">— Select product —</option>
                      {products.map(p => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}
                    </select>
                  </td>
                  <td><input className="form-input" style={{ fontSize: 12, padding: '6px 8px' }} value={line.desc} onChange={e => updateLine(i, 'desc', e.target.value)} placeholder="Description" /></td>
                  <td><input type="number" className="form-input" style={{ fontSize: 12, padding: '6px 8px', textAlign: 'center' }} value={line.qty} min={1} onChange={e => updateLine(i, 'qty', parseInt(e.target.value) || 1)} /></td>
                  <td><input type="number" className="form-input" style={{ fontSize: 12, padding: '6px 8px', textAlign: 'right', fontFamily: 'var(--mono)' }} value={line.unitCost} onChange={e => updateLine(i, 'unitCost', parseFloat(e.target.value) || 0)} /></td>
                  <td style={{ textAlign: 'right', fontFamily: 'var(--mono)', fontSize: 12 }}>{line.amount.toLocaleString()}</td>
                  <td><button onClick={() => setLines(lines.filter((_, idx) => idx !== i))} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text3)', fontSize: 14 }}>×</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button className="btn btn-ghost btn-sm" onClick={() => setLines([...lines, { productId: '', desc: '', qty: 1, unitCost: 0, amount: 0 }])}>+ Add Line</button>

        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 12 }}>
          <div style={{ width: 280, background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 15, fontWeight: 700 }}>
              <span>Invoice Total</span>
              <span style={{ fontFamily: 'var(--mono)', color: 'var(--accent)' }}>{tzs(total)}</span>
            </div>
          </div>
        </div>
      </div>

      <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 14, fontSize: 11, fontFamily: 'var(--mono)', color: 'var(--text3)' }}>
        After posting: GRN Interim (1121) clears · the configured supplier AP increases · Vendor ledger entry created · Supplier balance updated
      </div>

      {toast && <Toast message={toast} type={toastType} onClose={() => setToast('')} />}
    </VoucherPage>
  )
}
