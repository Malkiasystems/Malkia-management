import { postSalesReturn, type ReturnLine } from '../../lib/salesReturnPost'
import { useState, useEffect } from 'react'
import { supabase } from '../../lib/supabase'
import VoucherPage from '../../components/VoucherPage'
import { FG } from '../../components/FormHelpers'
import Toast from '../../components/Toast'
import { nextRef } from '../../lib/refs'
import { today, tzs } from '../../lib/utils'
import { validatePostingDate } from '../../lib/dateValidation'
import { useAuth } from '../../lib/useAuth'
import { useSettings } from '../../lib/settingsLoader'
import { checkApprovalRequired, submitForApproval } from '../../lib/useApproval'
import { useUserLocation } from '../../lib/useUserLocation'
import type { Page } from '../../lib/types'
import { rememberToast } from '../../lib/postedNotice'

interface Props { onNav: (p: Page) => void }
interface StockLoc { id: string; code: string; name: string }

export default function SalesReturn({ onNav }: Props) {
  const userLoc = useUserLocation()
  const { user, isSuperAdmin } = useAuth()
  const { settings } = useSettings()
  const vatEnabled = settings.tax?.vat_enabled ?? false
  const vatRate = settings.tax?.default_vat_rate ?? 18
  const [toast, setToast] = useState('')
  const [toastType, setToastType] = useState<'success'|'error'>('success')
  const [posting, setPosting] = useState(false)
  const [products, setProducts] = useState<{id:string;name:string;cost_price:number;selling_price:number;qty_on_hand:number}[]>([])
  const [cashAccounts, setCashAccounts] = useState<{id:string;code:string;name:string}[]>([])
  const [locations, setLocations] = useState<StockLoc[]>([])
  const [lines, setLines] = useState<ReturnLine[]>([{ productId: '', name: '', qty: 1, salePrice: 0, costPrice: 0, amount: 0 }])
  const [form, setForm] = useState({ date: today(), ref: '', customer: '', wa: '', originalRef: '', reason: 'defective', refundMethod: 'cash', refundAccountId: '', locationCode: '' })
  const set = (k: string, v: string) => setForm(f => ({ ...f, [k]: v }))

  useEffect(() => { loadData() }, [])

  const loadData = async () => {
    const [{ data: prods }, { data: cash }, { data: locs }] = await Promise.all([
      supabase.from('products').select('id, name, cost_price, selling_price, qty_on_hand').eq('is_active', true).order('name'),
      supabase.from('accounts').select('id, code, name').eq('category', 'Cash & Bank').eq('is_active', true).order('code'),
      supabase.from('stock_locations').select('id, code, name').eq('is_active', true).order('code'),
    ])
    if (prods) setProducts(prods)
    if (cash) {
      setCashAccounts(cash)
      const cashTill = cash.find(a => a.code === '1010')
      if (cashTill) set('refundAccountId', cashTill.id)
    }
    if (locs && locs.length > 0) {
      setLocations(locs)
      const defaultLoc =
        (userLoc.defaultLocationCode && locs.find(l => l.code === userLoc.defaultLocationCode)) ||
        locs.find(l => l.code === '1002' || /warehouse|godown/i.test(l.name)) ||
        locs[0]
      setForm(f => ({ ...f, locationCode: defaultLoc.code }))
    }
    const ref = await nextRef('sales_return')
    setForm(f => ({ ...f, ref }))
  }

  const updateLine = (i: number, field: keyof ReturnLine, val: string | number) => {
    const nl = [...lines]; nl[i] = { ...nl[i], [field]: val }
    if (field === 'productId') {
      const p = products.find(p => p.id === val)
      if (p) { nl[i].name = p.name; nl[i].salePrice = p.selling_price; nl[i].costPrice = p.cost_price; nl[i].amount = nl[i].qty * p.selling_price }
    }
    if (field === 'qty') nl[i].amount = (val as number) * nl[i].salePrice
    setLines(nl)
  }

  const total = lines.reduce((s, l) => s + l.amount, 0)
  const cogsReversal = lines.reduce((s, l) => s + l.costPrice * l.qty, 0)
  const showToast = (msg: string, type: 'success'|'error' = 'success') => { rememberToast(msg, type); setToast(msg); setToastType(type) }

  const post = async () => {
    if (!form.customer.trim()) { showToast('Customer name required', 'error'); return }
    if (lines.every(l => !l.productId)) { showToast('Add at least one product', 'error'); return }
    if (form.refundMethod !== 'credit' && form.refundMethod !== 'exchange' && !form.refundAccountId) { showToast('Select refund account', 'error'); return }
    if (form.refundMethod === 'credit' && !form.originalRef.trim()) { showToast('Enter the original sale reference for store credit.', 'error'); return }
    if (form.refundMethod === 'exchange' && lines.some(l => l.productId && !l.replacementId)) { showToast('Choose a replacement for each returned item.', 'error'); return }
    if (!user) { showToast('You must be signed in', 'error'); return }
    // Defence in depth: locked users cannot accept returns into another location.
    if (!userLoc.canPostFrom(form.locationCode)) {
      showToast(`You are locked to location ${userLoc.defaultLocationCode}. You cannot accept returns into ${form.locationCode}.`, 'error')
      return
    }
    const dateCheck = await validatePostingDate(form.date, isSuperAdmin())
    if (!dateCheck.allowed) { showToast(dateCheck.error || 'Date not allowed', 'error'); return }

    // ─── Approval gate ─────────────────────────────────────────────────
    // All sales returns need approval by default (physical stock coming back
    // needs verification). Super admin can bypass per setting.
    const check = await checkApprovalRequired('sales_return', { value: total })
    const canBypass = check.superAdminBypass && isSuperAdmin()
    if (check.requiresApproval && check.blockPosting && !canBypass) {
      await submitSalesReturnForApproval(check.reason || 'Approval required')
      return
    }

    setPosting(true)
    try {
      await postSalesReturn({form,lines,total},user.full_name,vatEnabled ? vatRate : 0)
      showToast(`${form.ref} posted · ${tzs(total)}`)
      setTimeout(() => onNav('vouchers'), 1500)
    } catch (err: any) {
      console.error(err); showToast(err.message || 'Something went wrong', 'error')
    } finally { setPosting(false) }
  }

  // ─── Approval submission ───────────────────────────────────────────────
  const submitSalesReturnForApproval = async (reason: string) => {
    if (!user) return
    setPosting(true)
    try {
      const { data: voucher, error: vErr } = await supabase.from('vouchers').insert({
        ref: form.ref, type: 'sales_return', posting_date: form.date,
        description: `Sales Return — ${form.customer}`,
        total_amount: total, status: 'pending_approval',
        notes: `${form.reason}${form.originalRef ? ' · Orig: ' + form.originalRef : ''}`,
        posted_by: user.full_name,
      }).select('id').single()
      if (vErr) throw new Error('Pending voucher: ' + vErr.message)

      const snapshot = {
        form: {
          date: form.date, ref: form.ref, customer: form.customer, wa: form.wa,
          originalRef: form.originalRef, reason: form.reason,
          refundMethod: form.refundMethod, refundAccountId: form.refundAccountId,
          locationCode: form.locationCode,
        },
        lines: lines
          .filter(l => l.productId && l.qty > 0)
          .map(l => ({
            productId: l.productId, name: l.name, qty: l.qty, replacementId: l.replacementId,
            salePrice: l.salePrice, costPrice: l.costPrice, amount: l.amount,
          })),
        total,
        cogsReversal,
      }

      const res = await submitForApproval({
        typeCode: 'sales_return',
        referenceType: 'voucher',
        referenceId: voucher!.id,
        referenceNumber: form.ref,
        summary: `Sales return from ${form.customer} · ${snapshot.lines.length} item(s) · ${form.reason}`,
        requestedValue: total,
        payload: snapshot,
        requestedBy: user.id,
      })
      if (!res.success) {
        await supabase.from('vouchers').delete().eq('id', voucher!.id)
        throw new Error(res.error || 'Submission failed')
      }

      // Don't redirect to /approvals — that's approver-only and would
      // show an Access Denied screen to non-approvers. Stay in the
      // vouchers hub instead so the submitter can keep working.
      const approverPhrase = res.assignedToName ? ` · Sent to ${res.assignedToName}` : ''
      showToast(`Submitted for approval · ${reason}${approverPhrase}`, 'success')
      setTimeout(() => onNav('vouchers'), 1500)
    } catch (e: any) {
      showToast(e.message || 'Submission failed', 'error')
    } finally {
      setPosting(false)
    }
  }

  return (
    <VoucherPage title="Sales Return" icon="" subtitle="Customer returns goods — reverses original sale" color="rgba(255,71,87,.12)"
      onPost={post} postLabel={posting ? 'Posting…' : 'Post Return'}
      journalNote="Dr Sales Returns (4050) · Cr Cash/AR · Dr Inventory (1110) · Cr COGS (5010) · Stock restored">
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="form-row">
          <FG label="Return Ref" req><input className="form-input" value={form.ref} readOnly  /></FG>
          <FG label="Date" req><input type="date" className="form-input" value={form.date} onChange={e => set('date', e.target.value)} /></FG>
          <FG label="Original Sale Ref"><input className="form-input" placeholder="CS-0042" value={form.originalRef} onChange={e => set('originalRef', e.target.value)} /></FG>
        </div>
        <div className="form-row">
          <FG label="Customer Name" req><input className="form-input" value={form.customer} onChange={e => set('customer', e.target.value)} /></FG>
          <FG label="WhatsApp"><input className="form-input" placeholder="+255 7XX XXX XXX" value={form.wa} onChange={e => set('wa', e.target.value)} /></FG>
        </div>
        <div className="form-row">
          <FG label="Return Reason">
            <select className="form-input" value={form.reason} onChange={e => set('reason', e.target.value)}>
              <option value="defective">Defective / Not Working</option>
              <option value="wrong">Wrong Item Delivered</option>
              <option value="changed">Customer Changed Mind</option>
              <option value="damaged">Damaged in Transit</option>
            </select>
          </FG>
          <FG label="Refund Method">
            <select className="form-input" value={form.refundMethod} onChange={e => set('refundMethod', e.target.value)}>
              <option value="cash">Cash Refund</option>
              <option value="mpesa">M-Pesa Refund</option>
              <option value="credit">Store Credit</option>
              <option value="exchange">Exchange Only</option>
            </select>
          </FG>
          <FG label="Return Location" req>
            <select
              className="form-input"
              value={form.locationCode}
              onChange={e => set('locationCode', e.target.value)}
              disabled={userLoc.isLocked}
              title={userLoc.isLocked ? `Locked to ${userLoc.defaultLocationCode}` : ''}
            >
              {locations.length === 0 && <option value="">— Loading —</option>}
              {locations.map(l => {
                const isMine = !userLoc.isLocked || userLoc.defaultLocationCode === l.code
                return (
                  <option key={l.id} value={l.code} disabled={!isMine}>
                    {l.code} — {l.name}{!isMine ? ' (not assigned)' : ''}
                  </option>
                )
              })}
            </select>
          </FG>
        </div>
        {form.refundMethod !== 'credit' && form.refundMethod !== 'exchange' && (
          <FG label="Refund From Account" req>
            <select className="form-input" value={form.refundAccountId} onChange={e => set('refundAccountId', e.target.value)}>
              <option value="">— Select account —</option>
              {cashAccounts.map(a => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
            </select>
          </FG>
        )}
      </div>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-title" style={{ marginBottom: 14 }}>Items Returned</div>
        {lines.map((line, i) => (
          <div className="mobile-line-grid" key={i} style={{ display: 'grid', gridTemplateColumns: '1fr 60px auto', gap: 8, marginBottom: 8, alignItems: 'center' }}>
            <label className="mobile-voucher-field mobile-full-field"><span className="mobile-field-caption">Product</span><select className="form-input" style={{ fontSize: 12 }} value={line.productId} onChange={e => updateLine(i, 'productId', e.target.value)}>
              <option value="">— Select product —</option>
              {products.map(p => <option key={p.id} value={p.id}>{p.name} · {tzs(p.selling_price)}</option>)}
            </select></label>
            <label className="mobile-voucher-field"><span className="mobile-field-caption">Return quantity</span><input type="number" className="form-input" style={{ textAlign: 'center' }} min={1} value={line.qty} onChange={e => updateLine(i, 'qty', parseInt(e.target.value) || 1)} /></label>
            {lines.length > 1 && <button onClick={() => setLines(lines.filter((_, idx) => idx !== i))} style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text3)', fontSize: 16 }}>×</button>}
          </div>
        ))}
        {form.refundMethod === 'exchange' && lines.map((l,i) => l.productId && <FG key={i} label={`Replacement for ${l.name} × ${l.qty}`}>
          <select className="form-input" value={l.replacementId || ''} onChange={e=>updateLine(i,'replacementId',e.target.value)}>
            <option value="">Choose an equal-value replacement</option>
            {products.filter(p=>p.selling_price===l.salePrice).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
          </select></FG>)}
        <button className="btn btn-ghost btn-sm" onClick={() => setLines([...lines, { productId: '', name: '', qty: 1, salePrice: 0, costPrice: 0, amount: 0 }])}>+ Add item</button>
        {total > 0 && (
          <div style={{ borderTop: '1px solid var(--border)', marginTop: 12, paddingTop: 10, display: 'flex', justifyContent: 'space-between', fontSize: 15, fontWeight: 700 }}>
            <span>{form.refundMethod === 'exchange' ? 'Exchange value' : form.refundMethod === 'credit' ? 'Store credit' : 'Refund total'}</span>
            <span style={{ fontFamily: 'var(--mono)', color: 'var(--red)' }}>{tzs(total)}</span>
          </div>
        )}
      </div>
      {toast && <Toast message={toast} type={toastType} onClose={() => setToast('')} />}
    </VoucherPage>
  )
}
