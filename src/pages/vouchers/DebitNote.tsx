import { useState, useEffect, useRef } from 'react'
import { supabase } from '../../lib/supabase'
import VoucherPage from '../../components/VoucherPage'
import { FG } from '../../components/FormHelpers'
import Toast from '../../components/Toast'
import { nextRef } from '../../lib/refs'
import { today, tzs } from '../../lib/utils'
import type { Page } from '../../lib/types'
import { rememberToast } from '../../lib/postedNotice'

interface Props { onNav: (p: Page) => void }

export default function DebitNote({ onNav }: Props) {
  const [toast, setToast] = useState('')
  const [toastType, setToastType] = useState<'success'|'error'>('success')
  const requestId = useRef(crypto.randomUUID())
  const [posting, setPosting] = useState(false)
  const [custResults, setCustResults] = useState<{id:string;name:string;balance:number}[]>([])
  const [selectedCust, setSelectedCust] = useState<{id:string;name:string;balance:number}|null>(null)
  const [showDrop, setShowDrop] = useState(false)
  const [form, setForm] = useState({ date: today(), ref: '', customer: '', originalInv: '', amount: '', reason: '', notes: '' })
  const set = (k: string, v: string) => setForm(f => ({ ...f, [k]: v }))

  useEffect(() => { loadNextRef() }, [])
  const loadNextRef = async () => {
    const ref = await nextRef('debit_note')
    setForm(f => ({ ...f, ref }))
  }

  const searchCust = async (val: string) => {
    setSelectedCust(null)
    set('customer', val)
    if (val.length < 2) { setCustResults([]); setShowDrop(false); return }
    const { data } = await supabase.from('customers').select('id, name, balance').eq('approval_status', 'approved').or(`name.ilike.%${val}%`).limit(6)
    if (data && data.length > 0) { setCustResults(data); setShowDrop(true) }
  }

  const showToast = (msg: string, type: 'success'|'error' = 'success') => { rememberToast(msg, type); setToast(msg); setToastType(type) }

  const post = async () => {
    if (!selectedCust) { showToast('Choose a customer from the search results.', 'error'); return }
    if (!form.amount || parseFloat(form.amount) <= 0) { showToast('Amount required', 'error'); return }
    if (!form.reason) { showToast('Select a reason', 'error'); return }
    setPosting(true)
    const amount = parseFloat(form.amount)
    try {
      const {data,error} = await supabase.rpc('post_trade_voucher',{p:{
        kind:'debit_note',request_id:requestId.current,party_id:selectedCust.id,date:form.date,amount,
        notes:[form.reason,form.originalInv,form.notes].filter(Boolean).join(' · '),
      }})
      if (error) throw error
      showToast(`${data.ref} posted · ${selectedCust.name} balance increased by ${tzs(amount)}`)
      setTimeout(() => onNav('vouchers'), 1500)
    } catch (err: any) {
      console.error(err); showToast(err.message || 'Something went wrong', 'error')
    } finally { setPosting(false) }
  }

  return (
    <VoucherPage title="Debit Note" icon="" subtitle="Charge customer additional amount — increases their balance" color="rgba(255,71,87,.12)"
      onPost={post} postLabel={posting ? 'Posting…' : 'Post Debit Note'}
      journalNote="Dr Accounts Receivable (1050) · Cr Revenue (4010) · Customer owes more">
      <div className="card">
        <div className="form-row">
          <FG label="Debit Note Ref" req><input className="form-input" value={form.ref} readOnly  /></FG>
          <FG label="Date" req><input type="date" className="form-input" value={form.date} onChange={e => set('date', e.target.value)} /></FG>
        </div>
        <div style={{ position: 'relative' }}>
          <FG label="Customer" req>
            <input className="form-input" placeholder="Type to search…" value={form.customer} onChange={e => searchCust(e.target.value)} />
          </FG>
          {showDrop && custResults.length > 0 && (
            <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, background: 'var(--surface)', border: '1px solid var(--accent)', borderRadius: 'var(--r)', zIndex: 50, boxShadow: '0 8px 24px rgba(0,0,0,.4)', overflow: 'hidden' }}>
              {custResults.map((c, i) => (
                <div key={i} onClick={() => { setSelectedCust(c); set('customer', c.name); setShowDrop(false) }}
                  style={{ padding: '10px 14px', cursor: 'pointer', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between' }}
                  onMouseEnter={e => (e.currentTarget.style.background = 'var(--surface2)')}
                  onMouseLeave={e => (e.currentTarget.style.background = 'transparent')}>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{c.name}</div>
                  <div style={{ fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>Balance: {tzs(c.balance || 0)}</div>
                </div>
              ))}
            </div>
          )}
        </div>
        {selectedCust && (
          <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: '8px 14px', marginBottom: 8, display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
            <span style={{ color: 'var(--text3)' }}>Current AR balance</span>
            <span style={{ fontFamily: 'var(--mono)', color: 'var(--accent)', fontWeight: 700 }}>{tzs(selectedCust.balance || 0)}</span>
          </div>
        )}
        <div className="form-row">
          <FG label="Original Invoice Ref"><input className="form-input" value={form.originalInv} onChange={e => set('originalInv', e.target.value)} placeholder="INV-0018" /></FG>
          <FG label="Amount (TZS)" req><input type="number" className="form-input" style={{ fontFamily: 'var(--mono)', fontSize: 16, fontWeight: 700 }} value={form.amount} onChange={e => set('amount', e.target.value)} placeholder="0" /></FG>
        </div>
        <FG label="Reason" req>
          <select className="form-input" value={form.reason} onChange={e => set('reason', e.target.value)}>
            <option value="">— Select reason —</option>
            <option>Underbilling correction</option>
            <option>Additional delivery charges</option>
            <option>Interest on overdue invoice</option>
            <option>Price adjustment</option>
          </select>
        </FG>
        <FG label="Notes"><textarea className="form-input" rows={2} style={{ resize: 'none' }} value={form.notes} onChange={e => set('notes', e.target.value)} /></FG>
      </div>
      {toast && <Toast message={toast} type={toastType} onClose={() => setToast('')} />}
    </VoucherPage>
  )
}
