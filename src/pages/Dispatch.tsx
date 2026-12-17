// ════════════════════════════════════════════════════════════════════════════
// Dispatch.tsx  (v2)
// Warehouse fulfillment queue — the stock man's main screen.
//  • Confirm a posted sales invoice as Dispatched (with a saved rider) or
//    Collected at the Warehouse/Godown counter.
//  • Partial dispatch: send some now, the rest later. The invoice stays in the
//    queue until a send marks it final.
//  • Batch: tick several invoices and dispatch them all to one rider at once.
//  • Search the queue, override the delivery address, and print a Pick List
//    (for the warehouse) or a Delivery Note (for the rider/customer).
// Stock already left at invoice posting; this tracks physical fulfilment only.
// Confirming requires the 'inventory.dispatch' permission.
// ════════════════════════════════════════════════════════════════════════════
import { useEffect, useState, useCallback } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/useAuth'
import { renderElementToPdfBlob } from '../lib/customerDocuments'
import { useInvoicePreview } from '../lib/useInvoicePreview'
import InvoicePreviewModal from '../components/InvoicePreviewModal'
import type { Page } from '../lib/types'

interface Props { onNav?: (p: Page) => void }

interface Line { qty: number; name: string }
interface Partial { rider_name: string | null; items_sent: string | null; dispatched_at: string | null; dispatched_by_name: string | null }
interface Invoice {
  id: string; ref: string; posting_date: string | null; created_at: string | null
  total_amount: number | null; delivery_address: string | null; delivery_phone?: string | null; posted_by: string | null
  customer_id: string | null
  customers?: { name: string | null; company: string | null; whatsapp: string | null } | null
  _lines?: Line[]; _partials?: Partial[]
}
interface DispatchRow {
  id: string; ref: string; status: string; is_final: boolean; rider_name: string | null
  items_sent: string | null; notes: string | null; dispatched_by_name: string | null; dispatched_at: string | null
}
interface Rider { id: string; name: string; phone: string | null }

const tzs = (n: number | null | undefined) => (n == null ? 0 : n).toLocaleString('en-TZ', { maximumFractionDigits: 0 })
function fmt(s: string | null): string {
  if (!s) return '—'
  const d = new Date(s)
  return isNaN(d.getTime()) ? s : d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}
const party = (i: Invoice) => i.customers?.company || i.customers?.name || 'Walk-in'

export default function Dispatch({ onNav: _onNav }: Props) {
  const { user, can, isSuperAdmin } = useAuth()
  const canDispatch = isSuperAdmin() || can('inventory.dispatch')

  // View / print the actual invoice (the copy the customer or their transport
  // agent signs on delivery) without leaving the dispatch queue. Same loader
  // and viewer the Customers page uses.
  const invoicePreview = useInvoicePreview()

  const [tab, setTab] = useState<'awaiting' | 'dispatched'>('awaiting')
  const [awaiting, setAwaiting] = useState<Invoice[]>([])
  const [done, setDone] = useState<DispatchRow[]>([])
  const [riders, setRiders] = useState<Rider[]>([])
  const [loading, setLoading] = useState(false)
  const [fromDate, setFromDate] = useState('')
  const [search, setSearch] = useState('')

  // single-confirm form state
  const [expanded, setExpanded] = useState<string | null>(null)
  const [rider, setRider] = useState('')
  const [notes, setNotes] = useState('')
  const [itemsSent, setItemsSent] = useState('')
  const [addr, setAddr] = useState('')
  const [isFinal, setIsFinal] = useState(true)

  // batch state
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [batchRider, setBatchRider] = useState('')

  const [busy, setBusy] = useState('')
  const [toast, setToast] = useState<{ msg: string; type: 'ok' | 'err' } | null>(null)
  const flash = (msg: string, type: 'ok' | 'err' = 'ok') => { setToast({ msg, type }); setTimeout(() => setToast(null), 3500) }

  const loadRiders = useCallback(async () => {
    const { data } = await supabase.from('riders').select('id, name, phone').eq('is_active', true).order('name')
    setRiders((data || []) as Rider[])
  }, [])

  // ── Manage Riders (Joe, 28 Sep) ──
  // The riders table existed with phone and is_active that no screen
  // could touch: riders were born by first use and lived forever. This
  // panel is the registry: full list including retired, rename (history
  // safe — sales store id AND name), phone, deactivate/reactivate, add.
  const [showManage, setShowManage] = useState(false)
  const [allRiders, setAllRiders] = useState<(Rider & { is_active: boolean })[]>([])
  const [editRider, setEditRider] = useState<Record<string, { name: string; phone: string }>>({})
  const [newRiderName, setNewRiderName] = useState('')
  const [newRiderPhone, setNewRiderPhone] = useState('')
  const [riderBusy, setRiderBusy] = useState(false)

  const loadAllRiders = useCallback(async () => {
    const { data } = await supabase.from('riders')
      .select('id, name, phone, is_active')
      .order('is_active', { ascending: false }).order('name')
    setAllRiders((data || []) as any)
  }, [])

  useEffect(() => { if (showManage) loadAllRiders() }, [showManage, loadAllRiders])

  const saveRiderEdit = async (id: string) => {
    const e = editRider[id]; if (!e || !e.name.trim()) return
    setRiderBusy(true)
    const { error } = await supabase.from('riders')
      .update({ name: e.name.trim(), phone: e.phone.trim() || null }).eq('id', id)
    setRiderBusy(false)
    if (error) { flash('Could not save rider: ' + error.message, 'err'); return }
    setEditRider(prev => { const n = { ...prev }; delete n[id]; return n })
    flash('Rider updated'); loadAllRiders(); loadRiders()
  }

  const toggleRiderActive = async (id: string, active: boolean) => {
    setRiderBusy(true)
    const { error } = await supabase.from('riders').update({ is_active: !active }).eq('id', id)
    setRiderBusy(false)
    if (error) { flash('Could not update rider: ' + error.message, 'err'); return }
    flash(!active ? 'Rider reactivated' : 'Rider retired — kept on old records, hidden from pickers')
    loadAllRiders(); loadRiders()
  }

  // Rider history (Joe, 28 Sep): click a rider in the registry to see
  // their book — customers delivered to, where, fees earned, POD cash
  // handled and still open. Cash sales matched by rider_id OR name (old
  // rows may be name-only); wholesale dispatches by name.
  const [openRiderId, setOpenRiderId] = useState<string | null>(null)
  const [riderHistory, setRiderHistory] = useState<{
    date: string; kind: 'sale' | 'dispatch'; ref: string; customer: string
    where: string; fee: number; pod_open: number; pod_total: number
  }[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)

  const openRiderBook = async (r: Rider & { is_active: boolean }) => {
    if (openRiderId === r.id) { setOpenRiderId(null); return }
    setOpenRiderId(r.id); setHistoryLoading(true); setRiderHistory([])
    try {
      const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10)
      const [sales, disp] = await Promise.all([
        supabase.from('vouchers')
          .select('ref, posting_date, status, total_amount, delivery_fee, delivery_destination, upcountry_bus, description, rider_id, rider_name, customers(name)')
          .eq('type', 'cash_sale')
          .or(`rider_id.eq.${r.id},rider_name.eq.${JSON.stringify(r.name)}`)
          .gte('posting_date', since)
          .in('status', ['posted', 'draft'])
          .order('posting_date', { ascending: false }).limit(200),
        supabase.from('invoice_dispatches')
          .select('ref, rider_name, dispatched_at, delivery_address, voucher_id')
          .eq('rider_name', r.name)
          .gte('dispatched_at', since)
          .order('dispatched_at', { ascending: false }).limit(200),
      ])
      const rows: typeof riderHistory = []
      for (const v of ((sales.data as any) || [])) {
        rows.push({
          date: v.posting_date, kind: 'sale', ref: v.ref,
          customer: v.customers?.name || (v.description || '').replace('Cash Sale — ', ''),
          where: v.delivery_destination || v.upcountry_bus || '',
          fee: v.delivery_fee || 0,
          pod_total: v.status === 'draft' || v.status === 'posted' ? (v.total_amount || 0) : 0,
          pod_open: v.status === 'draft' ? (v.total_amount || 0) : 0,
        })
      }
      for (const d of ((disp.data as any) || [])) {
        rows.push({
          date: (d.dispatched_at || '').slice(0, 10), kind: 'dispatch', ref: d.ref,
          customer: '', where: d.delivery_address || '', fee: 0, pod_total: 0, pod_open: 0,
        })
      }
      rows.sort((a, b) => b.date.localeCompare(a.date))
      setRiderHistory(rows)
    } finally { setHistoryLoading(false) }
  }

  const addRider = async () => {
    const n = newRiderName.trim(); if (!n) return
    if (allRiders.some(r => r.name.toLowerCase() === n.toLowerCase())) {
      flash('A rider with this name already exists', 'err'); return
    }
    setRiderBusy(true)
    const { error } = await supabase.from('riders')
      .insert({ name: n, phone: newRiderPhone.trim() || null, is_active: true })
    setRiderBusy(false)
    if (error) { flash('Could not add rider: ' + error.message, 'err'); return }
    setNewRiderName(''); setNewRiderPhone('')
    flash(`${n} registered`); loadAllRiders(); loadRiders()
  }

  const loadAwaiting = useCallback(async () => {
    setLoading(true)
    let q = supabase.from('vouchers')
      .select('id, ref, posting_date, created_at, total_amount, delivery_fee, delivery_address, delivery_phone, posted_by, customer_id, customers(name, company, whatsapp)')
      .eq('type', 'sales_invoice').eq('status', 'posted')
      .order('created_at', { ascending: false }).limit(400)
    if (fromDate) q = q.gte('posting_date', fromDate)
    const [{ data: invs, error }, { data: disp }, { data: holds }] = await Promise.all([
      q,
      supabase.from('invoice_dispatches').select('ref, is_final, rider_name, items_sent, dispatched_at, dispatched_by_name'),
      supabase.from('invoice_payment_holds').select('ref').eq('status', 'pending'),
    ])
    if (error) { setLoading(false); flash('Load failed: ' + error.message, 'err'); return }
    const heldRefs = new Set((holds || []).map((h: any) => h.ref))

    const finalRefs = new Set<string>()
    const partialsByRef = new Map<string, Partial[]>()
    ;(disp || []).forEach((d: any) => {
      if (d.is_final) finalRefs.add(d.ref)
      else {
        const arr = partialsByRef.get(d.ref) || []
        arr.push({ rider_name: d.rider_name, items_sent: d.items_sent, dispatched_at: d.dispatched_at, dispatched_by_name: d.dispatched_by_name })
        partialsByRef.set(d.ref, arr)
      }
    })
    let rows = ((invs || []) as unknown as Invoice[]).filter(i => !finalRefs.has(i.ref) && !heldRefs.has(i.ref))
    rows = rows.map(r => ({ ...r, _partials: partialsByRef.get(r.ref) || [] }))

    const ids = rows.map(r => r.id)
    if (ids.length) {
      const { data: lines } = await supabase.from('voucher_lines').select('voucher_id, qty, products(name)').in('voucher_id', ids)
      const byV = new Map<string, Line[]>()
      ;(lines || []).forEach((l: any) => {
        const arr = byV.get(l.voucher_id) || []
        arr.push({ qty: l.qty, name: l.products?.name || 'Item' }); byV.set(l.voucher_id, arr)
      })
      rows = rows.map(r => ({ ...r, _lines: byV.get(r.id) || [] }))
      // An invoice that only charges a service (e.g. a delivery fee billed on its
      // own) has no goods on it, so there is nothing to dispatch.
      rows = rows.filter(r => (r._lines || []).length > 0 || !(Number((r as any).delivery_fee) > 0))
    }
    setAwaiting(rows); setLoading(false)
  }, [fromDate])

  const loadDone = useCallback(async () => {
    setLoading(true)
    const { data } = await supabase.from('invoice_dispatches')
      .select('id, ref, status, is_final, rider_name, items_sent, notes, dispatched_by_name, dispatched_at')
      .order('dispatched_at', { ascending: false }).limit(400)
    setDone((data || []) as DispatchRow[]); setLoading(false)
  }, [])

  useEffect(() => { loadRiders() }, [loadRiders])
  useEffect(() => { if (tab === 'awaiting') loadAwaiting(); else loadDone() }, [tab, loadAwaiting, loadDone])

  // Save a rider to the saved list if it's new
  const rememberRider = async (name: string) => {
    const n = name.trim(); if (!n) return
    if (riders.some(r => r.name.toLowerCase() === n.toLowerCase())) return
    await supabase.from('riders').insert({ name: n }).then(() => loadRiders())
  }

  const confirmOne = async (inv: Invoice, status: 'dispatched' | 'collected') => {
    if (status === 'dispatched' && !rider.trim()) { flash('Choose or enter the rider / driver name.', 'err'); return }
    setBusy(inv.id)
    const { error } = await supabase.from('invoice_dispatches').insert({
      voucher_id: inv.id, ref: inv.ref, status,
      rider_name: status === 'dispatched' ? rider.trim() : null,
      items_sent: itemsSent.trim() || null,
      delivery_address: addr.trim() || null,
      notes: notes.trim() || null,
      is_final: status === 'collected' ? true : isFinal,
      dispatched_by: user?.id || null, dispatched_by_name: user?.full_name || null,
    })
    setBusy('')
    if (error) { flash('Failed: ' + error.message, 'err'); return }
    if (status === 'dispatched') rememberRider(rider)
    flash(isFinal || status === 'collected' ? `${inv.ref} done` : `${inv.ref} partial recorded`)
    setExpanded(null); setRider(''); setNotes(''); setItemsSent(''); setAddr(''); setIsFinal(true)
    if (isFinal || status === 'collected') setAwaiting(prev => prev.filter(i => i.id !== inv.id))
    else loadAwaiting()
  }

  const confirmBatch = async () => {
    if (!batchRider.trim()) { flash('Choose the rider for this batch.', 'err'); return }
    setBusy('batch')
    const chosen = awaiting.filter(i => selected.has(i.id))
    const rows = chosen.map(i => ({
      voucher_id: i.id, ref: i.ref, status: 'dispatched', rider_name: batchRider.trim(),
      is_final: true, dispatched_by: user?.id || null, dispatched_by_name: user?.full_name || null,
    }))
    const { error } = await supabase.from('invoice_dispatches').insert(rows)
    setBusy('')
    if (error) { flash('Batch failed: ' + error.message, 'err'); return }
    rememberRider(batchRider)
    flash(`${rows.length} invoices dispatched to ${batchRider.trim()}`)
    const ids = new Set(chosen.map(i => i.id))
    setAwaiting(prev => prev.filter(i => !ids.has(i.id)))
    setSelected(new Set()); setBatchRider('')
  }

  const toggle = (id: string) => setSelected(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n })

  // PDFs
  const printDoc = async (inv: Invoice, kind: 'pick' | 'note') => {
    setBusy(inv.id + kind)
    try {
      const el = kind === 'pick' ? buildPickList(inv) : buildDeliveryNote(inv, addr.trim() || inv.delivery_address || '', rider.trim())
      document.body.appendChild(el)
      const blob = await renderElementToPdfBlob(el)
      document.body.removeChild(el)
      const url = URL.createObjectURL(blob); const a = document.createElement('a')
      a.href = url; a.download = `${inv.ref}-${kind === 'pick' ? 'picklist' : 'delivery-note'}.pdf`; a.click(); URL.revokeObjectURL(url)
    } catch (e: any) { flash('PDF failed: ' + (e?.message || 'unknown'), 'err') }
    finally { setBusy('') }
  }

  const visible = awaiting.filter(i => {
    if (!search.trim()) return true
    const s = search.trim().toLowerCase()
    return i.ref.toLowerCase().includes(s) || party(i).toLowerCase().includes(s) || (i.customers?.whatsapp || '').includes(s)
  })

  return (
    <div style={{ padding: 20, maxWidth: 1100, margin: '0 auto' }}>
      <h1 style={{ fontSize: 22, fontWeight: 800, margin: 0 }}>Dispatch</h1>
      <p style={{ color: 'var(--text3)', fontSize: 13, marginTop: 4 }}>
        Posted sales invoices waiting to be sent out. Confirming records who sent it, when, and the rider. It does not move stock.
      </p>

      <button onClick={() => setShowManage(v => !v)}
        style={{ marginTop: 8, padding: '7px 14px', borderRadius: 8, fontSize: 12.5, fontWeight: 700, cursor: 'pointer',
          display: 'inline-flex', alignItems: 'center', gap: 7,
          border: `1px solid ${showManage ? 'var(--accent)' : 'var(--border2)'}`,
          background: showManage ? 'var(--accent-dim)' : 'transparent',
          color: showManage ? 'var(--accent)' : 'var(--text2)' }}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><circle cx="5.5" cy="17.5" r="3.5"/><circle cx="18.5" cy="17.5" r="3.5"/><path d="M15 17.5h-4l-3-9h3l4 6h3.5"/><path d="M12 8.5h3l1.5 3"/></svg>
        {showManage ? 'Close rider registry' : 'Manage riders'}
      </button>

      {showManage && (
        <div className="card" style={{ marginTop: 10, padding: '14px 16px' }}>
          <div style={{ fontSize: 11, fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: '.6px', color: 'var(--text3)', marginBottom: 10 }}>
            Rider registry · {allRiders.filter(r => r.is_active).length} active · {allRiders.filter(r => !r.is_active).length} retired
          </div>
          <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
            <input className="form-input" placeholder="New rider name *" value={newRiderName}
              onChange={e => setNewRiderName(e.target.value)} style={{ flex: 2, minWidth: 160 }} />
            <input className="form-input" placeholder="Phone / WhatsApp" value={newRiderPhone}
              onChange={e => setNewRiderPhone(e.target.value)} style={{ flex: 1, minWidth: 130 }} />
            <button className="btn btn-primary btn-sm" disabled={riderBusy || !newRiderName.trim()} onClick={addRider}>
              ＋ Register rider
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {allRiders.map(r => {
              const e = editRider[r.id]
              return (
                <div key={r.id} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap',
                  padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border)',
                  opacity: r.is_active ? 1 : 0.55 }}>
                  {e ? (
                    <>
                      <input className="form-input" value={e.name} style={{ flex: 2, minWidth: 140, padding: '5px 8px', fontSize: 12.5 }}
                        onChange={ev => setEditRider(prev => ({ ...prev, [r.id]: { ...e, name: ev.target.value } }))} />
                      <input className="form-input" value={e.phone} placeholder="Phone" style={{ flex: 1, minWidth: 110, padding: '5px 8px', fontSize: 12.5 }}
                        onChange={ev => setEditRider(prev => ({ ...prev, [r.id]: { ...e, phone: ev.target.value } }))} />
                      <button className="btn btn-primary btn-sm" disabled={riderBusy} onClick={() => saveRiderEdit(r.id)}>Save</button>
                      <button className="btn btn-ghost btn-sm" onClick={() => setEditRider(prev => { const n = { ...prev }; delete n[r.id]; return n })}>Cancel</button>
                    </>
                  ) : (
                    <>
                      <span onClick={() => openRiderBook(r)}
                        title="Click to open this rider's delivery book"
                        style={{ flex: 2, minWidth: 140, fontWeight: 600, fontSize: 13, cursor: 'pointer', color: openRiderId === r.id ? 'var(--accent)' : undefined, textDecoration: 'underline', textDecorationStyle: 'dotted', textUnderlineOffset: 3 }}>{r.name}</span>
                      <span style={{ flex: 1, minWidth: 110, fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--text3)' }}>{r.phone || 'no phone'}</span>
                      {!r.is_active && <span style={{ fontSize: 9.5, fontFamily: 'var(--mono)', padding: '2px 7px', borderRadius: 5, background: 'var(--surface2)', color: 'var(--text3)' }}>RETIRED</span>}
                      <button className="btn btn-ghost btn-sm" onClick={() => setEditRider(prev => ({ ...prev, [r.id]: { name: r.name, phone: r.phone || '' } }))}>Edit</button>
                      <button className="btn btn-ghost btn-sm" disabled={riderBusy}
                        style={{ color: r.is_active ? 'var(--red)' : 'var(--green)' }}
                        onClick={() => toggleRiderActive(r.id, r.is_active)}>
                        {r.is_active ? 'Retire' : 'Reactivate'}
                      </button>
                    </>
                  )}
                  {openRiderId === r.id && (
                    <div style={{ width: '100%', marginTop: 8, paddingTop: 8, borderTop: '1px dashed var(--border2)' }}>
                      {historyLoading ? (
                        <div style={{ fontSize: 12, color: 'var(--text3)' }}>Loading {r.name}'s deliveries…</div>
                      ) : riderHistory.length === 0 ? (
                        <div style={{ fontSize: 12, color: 'var(--text3)' }}>No deliveries recorded for {r.name} in the last 90 days. (Sales before the rider feature carry no rider data.)</div>
                      ) : (
                        <>
                          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 8, fontSize: 11.5, fontFamily: 'var(--mono)' }}>
                            <span>Deliveries: <b>{riderHistory.length}</b></span>
                            <span style={{ color: 'var(--red)' }}>Fees earned: <b>TZS {riderHistory.reduce((t, x) => t + x.fee, 0).toLocaleString()}</b></span>
                            <span style={{ color: 'var(--yellow)' }}>POD handled: <b>TZS {riderHistory.reduce((t, x) => t + (x.kind === 'sale' ? x.pod_total : 0), 0).toLocaleString()}</b></span>
                            <span style={{ color: riderHistory.some(x => x.pod_open > 0) ? 'var(--red)' : 'var(--green)' }}>POD still held: <b>TZS {riderHistory.reduce((t, x) => t + x.pod_open, 0).toLocaleString()}</b></span>
                            <span style={{ color: 'var(--text3)' }}>last 90 days</span>
                          </div>
                          <div className="table-wrap" style={{ maxHeight: 260, overflowY: 'auto' }}>
                            <table className="data-table" style={{ width: '100%', fontSize: 12 }}>
                              <thead><tr>
                                <th>Date</th><th>Ref</th><th>Customer</th><th>Where</th>
                                <th className="td-right">Fee</th><th className="td-right">POD open</th>
                              </tr></thead>
                              <tbody>
                                {riderHistory.map((h, i) => (
                                  <tr key={h.ref + i}>
                                    <td className="td-mono">{h.date}</td>
                                    <td className="td-mono">{h.ref}{h.kind === 'dispatch' ? ' · WHL' : ''}</td>
                                    <td>{h.customer || (h.kind === 'dispatch' ? 'Wholesale dispatch' : '—')}</td>
                                    <td style={{ color: 'var(--text3)' }}>{h.where || '—'}</td>
                                    <td className="td-right td-mono">{h.fee > 0 ? h.fee.toLocaleString() : '—'}</td>
                                    <td className="td-right td-mono" style={{ color: h.pod_open > 0 ? 'var(--yellow)' : undefined }}>{h.pod_open > 0 ? h.pod_open.toLocaleString() : '—'}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )
            })}
            {allRiders.length === 0 && <div style={{ fontSize: 12.5, color: 'var(--text3)' }}>No riders yet — register the first one above.</div>}
          </div>
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, margin: '12px 0', alignItems: 'center', flexWrap: 'wrap' }}>
        {([['awaiting', `Awaiting Dispatch${visible.length ? ` (${visible.length})` : ''}`], ['dispatched', 'Dispatched']] as const).map(([k, label]) => (
          <button key={k} onClick={() => { setTab(k); setExpanded(null); setSelected(new Set()) }}
            style={{ padding: '7px 14px', borderRadius: 8, fontSize: 13, fontWeight: 700, cursor: 'pointer',
              border: `1px solid ${tab === k ? 'var(--accent)' : 'var(--border)'}`,
              background: tab === k ? 'var(--accent)' : 'var(--surface2)', color: tab === k ? '#fff' : 'var(--text2)' }}>{label}</button>
        ))}
        {tab === 'awaiting' && (
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 6, alignItems: 'center' }}>
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search invoice / customer"
              style={{ padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface2)', color: 'var(--text)', fontSize: 12, width: 200 }} />
            <label style={{ fontSize: 11, color: 'var(--text3)' }}>From</label>
            <input type="date" value={fromDate} onChange={e => setFromDate(e.target.value)}
              style={{ padding: '6px 8px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface2)', color: 'var(--text)', fontSize: 12 }} />
          </div>
        )}
      </div>

      {!canDispatch && (
        <div style={{ padding: 12, borderRadius: 8, background: 'var(--surface2)', border: '1px solid var(--border)', fontSize: 12, color: 'var(--text3)', marginBottom: 12 }}>
          You can view the queue but need the "Confirm Dispatch" permission to mark invoices dispatched.
        </div>
      )}

      {/* saved-riders datalist */}
      <datalist id="riders-list">{riders.map(r => <option key={r.id} value={r.name} />)}</datalist>

      {/* batch action bar */}
      {tab === 'awaiting' && canDispatch && selected.size > 0 && (
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: 12, marginBottom: 10, borderRadius: 10, background: 'var(--accent-dim, rgba(94,168,162,.12))', border: '1px solid var(--accent)' }}>
          <span style={{ fontSize: 13, fontWeight: 700 }}>{selected.size} selected</span>
          <input list="riders-list" value={batchRider} onChange={e => setBatchRider(e.target.value)} placeholder="Rider for all selected"
            style={{ flex: 1, maxWidth: 260, padding: '7px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', fontSize: 13 }} />
          <button disabled={!!busy} onClick={confirmBatch} style={{ padding: '7px 14px', borderRadius: 8, background: 'var(--accent)', color: '#fff', border: 'none', cursor: 'pointer', fontSize: 13, fontWeight: 700 }}>
            {busy === 'batch' ? 'Dispatching…' : `Dispatch ${selected.size} to rider`}
          </button>
          <button onClick={() => setSelected(new Set())} style={{ padding: '7px 12px', borderRadius: 8, background: 'var(--surface2)', color: 'var(--text2)', border: '1px solid var(--border)', cursor: 'pointer', fontSize: 12 }}>Clear</button>
        </div>
      )}

      {loading && <div style={{ padding: 30, textAlign: 'center', color: 'var(--text3)' }}>Loading…</div>}

      {/* AWAITING */}
      {!loading && tab === 'awaiting' && (
        visible.length === 0
          ? <div style={{ padding: 30, textAlign: 'center', color: 'var(--text3)' }}>Nothing awaiting dispatch.</div>
          : visible.map(inv => (
            <div key={inv.id} style={{ border: `1px solid ${selected.has(inv.id) ? 'var(--accent)' : 'var(--border)'}`, borderRadius: 10, padding: 14, marginBottom: 10, background: 'var(--surface)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                <div style={{ display: 'flex', gap: 10 }}>
                  {canDispatch && <input type="checkbox" checked={selected.has(inv.id)} onChange={() => toggle(inv.id)} style={{ marginTop: 4 }} />}
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontWeight: 800, fontFamily: 'var(--mono)' }}>{inv.ref}</span>
                      <ViewInvoiceBtn busy={invoicePreview.loading} onClick={() => invoicePreview.openByRef(inv.ref)} />
                    </div>
                    <div style={{ fontSize: 13, fontWeight: 600, marginTop: 2 }}>{party(inv)}</div>
                    {inv.customers?.whatsapp && <div style={{ fontSize: 12, color: 'var(--text3)' }}>{inv.customers.whatsapp}</div>}
                    {inv.delivery_address && <div style={{ fontSize: 12, color: 'var(--text2)', marginTop: 2 }}>📍 {inv.delivery_address}</div>}
                    {inv.delivery_phone && inv.delivery_phone !== inv.customers?.whatsapp && <div style={{ fontSize: 12, color: 'var(--text2)', marginTop: 2 }}>Receiver: <span style={{ fontFamily: 'var(--mono)' }}>{inv.delivery_phone}</span></div>}
                    <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>Posted {fmt(inv.created_at || inv.posting_date)} · {tzs(inv.total_amount)} TZS</div>
                    {inv._partials && inv._partials.length > 0 && (
                      <div style={{ fontSize: 11, color: 'var(--yellow, #d97706)', marginTop: 4, fontWeight: 600 }}>
                        Partially sent: {inv._partials.map((p) => `${p.items_sent || 'items'} (${p.rider_name || 'counter'})`).join('; ')}
                      </div>
                    )}
                  </div>
                </div>
                {canDispatch && (
                  <button onClick={() => { setExpanded(expanded === inv.id ? null : inv.id); setRider(''); setNotes(''); setItemsSent(''); setAddr(inv.delivery_address || ''); setIsFinal(true) }}
                    style={{ padding: '7px 14px', borderRadius: 8, background: 'var(--accent)', color: '#fff', border: 'none', cursor: 'pointer', fontSize: 13, fontWeight: 700, whiteSpace: 'nowrap' }}>
                    {expanded === inv.id ? 'Close' : 'Confirm'}
                  </button>
                )}
              </div>

              {inv._lines && inv._lines.length > 0 && (
                <div style={{ marginTop: 10, fontSize: 12, color: 'var(--text2)', display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  {inv._lines.map((l, idx) => (
                    <span key={idx} style={{ padding: '3px 8px', borderRadius: 6, background: 'var(--surface2)', border: '1px solid var(--border)' }}>{l.qty} × {l.name}</span>
                  ))}
                </div>
              )}

              {expanded === inv.id && canDispatch && (
                <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                    <input list="riders-list" value={rider} onChange={e => setRider(e.target.value)} placeholder="Rider / driver (required for delivery)"
                      style={inp} />
                    <input value={addr} onChange={e => setAddr(e.target.value)} placeholder="Deliver to (override address)"
                      style={inp} />
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
                    <input value={itemsSent} onChange={e => setItemsSent(e.target.value)} placeholder="What is going in this trip? (for partial sends)"
                      style={inp} />
                    <input value={notes} onChange={e => setNotes(e.target.value)} placeholder="Notes (optional)" style={inp} />
                  </div>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, marginBottom: 10, cursor: 'pointer' }}>
                    <input type="checkbox" checked={isFinal} onChange={e => setIsFinal(e.target.checked)} />
                    This completes the invoice (untick if more is still to follow)
                  </label>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button disabled={!!busy} onClick={() => confirmOne(inv, 'dispatched')}
                      style={{ padding: '8px 16px', borderRadius: 8, background: 'var(--accent)', color: '#fff', border: 'none', cursor: 'pointer', fontSize: 13, fontWeight: 700 }}>
                      {busy === inv.id ? 'Saving…' : (isFinal ? 'Dispatch with rider' : 'Record partial send')}
                    </button>
                    <button disabled={!!busy} onClick={() => confirmOne(inv, 'collected')}
                      style={{ padding: '8px 16px', borderRadius: 8, background: 'var(--surface2)', color: 'var(--text)', border: '1px solid var(--border)', cursor: 'pointer', fontSize: 13, fontWeight: 700 }}>
                      Collected at Warehouse/Godown
                    </button>
                    <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                      <button disabled={!!busy} onClick={() => printDoc(inv, 'pick')} style={ghost}>🖨 Pick List</button>
                      <button disabled={!!busy} onClick={() => printDoc(inv, 'note')} style={ghost}>🖨 Delivery Note</button>
                    </div>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 6 }}>Rider is required for a delivery; not needed for a counter collection.</div>
                </div>
              )}
            </div>
          ))
      )}

      {/* DISPATCHED */}
      {!loading && tab === 'dispatched' && (
        done.length === 0
          ? <div style={{ padding: 30, textAlign: 'center', color: 'var(--text3)' }}>No dispatched invoices yet.</div>
          : (
            <div style={{ border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead><tr style={{ background: 'var(--surface2)' }}>
                  {['Invoice', 'Status', 'Rider', 'Items sent', 'By', 'When'].map(h => (
                    <th key={h} style={{ textAlign: 'left', padding: '10px 12px', color: 'var(--text2)', fontWeight: 700, borderBottom: '1px solid var(--border)' }}>{h}</th>
                  ))}
                </tr></thead>
                <tbody>
                  {done.map(d => (
                    <tr key={d.id} style={{ borderBottom: '1px solid var(--border)' }}>
                      <td style={{ padding: '9px 12px', fontFamily: 'var(--mono)' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                          {d.ref}
                          <ViewInvoiceBtn busy={invoicePreview.loading} onClick={() => invoicePreview.openByRef(d.ref)} />
                        </span>
                      </td>
                      <td style={{ padding: '9px 12px' }}>
                        <span style={{ fontSize: 11, fontWeight: 700, padding: '2px 8px', borderRadius: 6,
                          background: d.status === 'collected' ? 'var(--surface2)' : (d.is_final ? 'var(--accent-dim, rgba(94,168,162,.15))' : 'rgba(217,119,6,.15)'),
                          color: d.status === 'collected' ? 'var(--text2)' : (d.is_final ? 'var(--accent)' : 'var(--yellow, #d97706)') }}>
                          {d.status === 'collected' ? 'Collected' : (d.is_final ? 'Dispatched' : 'Partial')}
                        </span>
                      </td>
                      <td style={{ padding: '9px 12px' }}>{d.rider_name || '—'}</td>
                      <td style={{ padding: '9px 12px', color: 'var(--text3)' }}>{d.items_sent || ''}</td>
                      <td style={{ padding: '9px 12px' }}>{d.dispatched_by_name || '—'}</td>
                      <td style={{ padding: '9px 12px', whiteSpace: 'nowrap' }}>{fmt(d.dispatched_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
      )}

      <InvoicePreviewModal
        voucher={invoicePreview.voucher}
        settings={invoicePreview.settings}
        onClose={invoicePreview.close}
        domId="dispatch-invoice-preview"
      />
      {invoicePreview.error && (
        <div onClick={invoicePreview.close} style={{ position: 'fixed', bottom: 64, left: '50%', transform: 'translateX(-50%)', padding: '10px 18px', borderRadius: 8, color: '#fff', background: 'var(--red, #dc2626)', fontSize: 13, fontWeight: 600, zIndex: 9999, cursor: 'pointer' }}>
          Could not open invoice: {invoicePreview.error}
        </div>
      )}

      {toast && (
        <div style={{ position: 'fixed', bottom: 20, left: '50%', transform: 'translateX(-50%)', padding: '10px 18px', borderRadius: 8, color: '#fff', background: toast.type === 'ok' ? 'var(--green, #16a34a)' : 'var(--red, #dc2626)', fontSize: 13, zIndex: 1000 }}>
          {toast.msg}
        </div>
      )}
    </div>
  )
}

const inp: React.CSSProperties = { flex: 1, minWidth: 200, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface2)', color: 'var(--text)', fontSize: 13 }
const ghost: React.CSSProperties = { padding: '8px 12px', borderRadius: 8, background: 'var(--surface2)', color: 'var(--text2)', border: '1px solid var(--border)', cursor: 'pointer', fontSize: 12, fontWeight: 700 }

// Eye button beside an invoice number: opens the invoice for viewing/printing.
function ViewInvoiceBtn({ onClick, busy }: { onClick: () => void; busy?: boolean }) {
  return (
    <button type="button" onClick={onClick} disabled={busy} title="View / print invoice" aria-label="View or print invoice"
      style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 26, height: 26, padding: 0, borderRadius: 7, border: '1px solid var(--border)', background: 'var(--surface2)', color: 'var(--accent)', cursor: busy ? 'wait' : 'pointer', flexShrink: 0 }}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
    </button>
  )
}

// ─── printable builders ────────────────────────────────────────────────────
function baseEl(): HTMLDivElement {
  const el = document.createElement('div')
  el.style.position = 'fixed'; el.style.left = '-10000px'; el.style.top = '0'; el.style.width = '760px'
  el.style.padding = '28px'; el.style.background = '#fff'; el.style.color = '#1a1a1a'; el.style.fontFamily = 'Arial, sans-serif'; el.style.fontSize = '13px'
  return el
}
function lineRows(inv: Invoice, withPrice: boolean): string {
  return (inv._lines || []).map(l =>
    `<tr><td style="padding:7px;border-top:1px solid #eee">${l.name}</td>
     <td style="padding:7px;text-align:right;border-top:1px solid #eee;font-weight:700">${l.qty}</td>
     ${withPrice ? `<td style="padding:7px;text-align:right;border-top:1px solid #eee">☐</td>` : ''}</tr>`).join('')
}
function buildPickList(inv: Invoice): HTMLDivElement {
  const el = baseEl()
  el.innerHTML = `
    <div style="border-bottom:2px solid #5EA8A2;padding-bottom:10px;margin-bottom:14px">
      <div style="font-size:18px;font-weight:800;color:#5E2230">PICK LIST</div>
      <div style="color:#666">${inv.ref} · ${party(inv)}</div>
    </div>
    <table style="width:100%;border-collapse:collapse">
      <thead><tr style="background:#f4f4f4"><th style="padding:7px;text-align:left">Item</th>
      <th style="padding:7px;text-align:right">Qty</th><th style="padding:7px;text-align:right">Picked</th></tr></thead>
      <tbody>${lineRows(inv, true)}</tbody>
    </table>
    <div style="margin-top:24px;font-size:11px;color:#666">Picked by: ____________________   Checked by: ____________________</div>`
  return el
}
function buildDeliveryNote(inv: Invoice, address: string, rider: string): HTMLDivElement {
  const el = baseEl()
  el.innerHTML = `
    <div style="display:flex;justify-content:space-between;border-bottom:2px solid #5EA8A2;padding-bottom:10px;margin-bottom:14px">
      <div><div style="font-size:18px;font-weight:800;color:#5E2230">Malkia Wellness Group Ltd</div>
        <div style="color:#666">Delivery Note</div></div>
      <div style="text-align:right"><div style="font-size:15px;font-weight:800">${inv.ref}</div>
        <div style="color:#666">${new Date().toLocaleDateString('en-GB')}</div></div>
    </div>
    <div style="margin-bottom:12px">
      <div><b>Customer:</b> ${party(inv)}</div>
      ${inv.customers?.whatsapp ? `<div><b>Phone:</b> ${inv.customers.whatsapp}</div>` : ''}
      ${inv.delivery_phone && inv.delivery_phone !== inv.customers?.whatsapp ? `<div><b>Receiver phone:</b> ${esc(inv.delivery_phone)}</div>` : ''}
      ${address ? `<div><b>Deliver to:</b> ${address}</div>` : ''}
      ${rider ? `<div><b>Rider:</b> ${rider}</div>` : ''}
    </div>
    <table style="width:100%;border-collapse:collapse;margin-bottom:16px">
      <thead><tr style="background:#f4f4f4"><th style="padding:7px;text-align:left">Item</th>
      <th style="padding:7px;text-align:right">Qty</th></tr></thead>
      <tbody>${lineRows(inv, false)}</tbody>
    </table>
    <div style="font-size:12px;margin-top:30px">Received in good condition:</div>
    <div style="font-size:12px;margin-top:16px">Name: ____________________   Signature: ____________________   Date: __________</div>`
  return el
}

// Text typed by staff goes into the printed note as text, never as markup.
function esc(v: string): string {
  return v.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
}
