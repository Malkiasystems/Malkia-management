import { useEffect, useRef, useState } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/useAuth'
import { tzs } from '../lib/utils'

export interface TradeOpenItem {
  id: string
  party: string
  name: string
  ref: string
  type: string
  remaining: number
}
interface Difference {
  party_id: string
  party_name: string
  stored_balance: number
  statement_balance: number
  open_balance: number
}

export default function TradeReconciliation({ side, items, reload }: {
  side: 'AR' | 'AP'; items: TradeOpenItem[]; reload: () => Promise<void>
}) {
  const { user, permissions } = useAuth()
  const canApply = user?.is_super_admin || permissions.includes(side === 'AR' ? 'accounting.receipt' : 'accounting.create')
  const [differences, setDifferences] = useState<Difference[]>([])
  const [error, setError] = useState('')
  const [creditId, setCreditId] = useState('')
  const [invoiceId, setInvoiceId] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const request = useRef(crypto.randomUUID())
  // Refresh the comparison when the parent reloads its open items.
  const version = items.map(i => i.id + ':' + i.remaining).join('|')
  useEffect(() => {
    let active = true
    supabase.from('trade_balance_discrepancies').select('*').eq('side',side).order('party_name')
      .then(({data, error}) => {
        if (!active) return
        setError(error?.message || '')
        setDifferences(data || [])
      })
    return () => { active = false }
  }, [side, version])
  const credits = items.filter(i => i.remaining < 0)
  const credit = credits.find(i => i.id === creditId)
  const invoices = items.filter(i => i.party === credit?.party && (i.type === 'invoice' || i.type === 'debit_note') && i.remaining > 0)
  const invoice = invoices.find(i => i.id === invoiceId)
  const amount = credit && invoice ? Math.min(-credit.remaining, invoice.remaining) : 0
  const apply = async () => {
    if (!credit || !invoice || !amount || busy) return
    setBusy(true)
    try {
      const { error } = await supabase.rpc('apply_trade_credit', {
        p_side: side, p_party: credit.party, p_credit: credit.id, p_invoice: invoice.id,
        p_amount: amount, p_request: request.current,
      })
      if (error) throw error
      setMessage(`Applied ${tzs(amount)} from ${credit.ref} to ${invoice.ref}.`)
      setCreditId('')
      setInvoiceId('')
      request.current = crypto.randomUUID()
      await reload()
    } catch (err) {
      setMessage((err as {message?: string}).message || 'Unable to apply credit.')
    } finally { setBusy(false) }
  }
  return <>
    {error && <p role="alert">Balance comparison unavailable. {error}</p>}
    {differences.length > 0 && <details className="card" style={{padding:16,marginBottom:12}}>
      <summary>Review balance differences ({differences.length})</summary>
      <div className="table-wrap"><table>
        <thead><tr><th>{side === 'AR' ? 'Customer' : 'Supplier'}</th><th>Stored balance</th><th>Statement balance</th><th>Net open items</th></tr></thead>
        <tbody>{differences.map(d => <tr key={d.party_id}><td>{d.party_name}</td>
          <td>{tzs(d.stored_balance)}</td><td>{tzs(d.statement_balance)}</td><td>{tzs(d.open_balance)}</td></tr>)}</tbody>
      </table></div>
    </details>}
    {canApply && credits.length > 0 && <details className="card" style={{padding:16,marginBottom:12}}>
      <summary>Apply a credit to an invoice</summary>
      <label>Available credit<select className="form-input" disabled={busy} value={creditId} onChange={e => {
        setCreditId(e.target.value); setInvoiceId(''); setMessage(''); request.current = crypto.randomUUID()
      }}><option value="">Choose a credit</option>
        {credits.map(i => <option key={i.id} value={i.id}>{i.name} · {i.ref} · {tzs(-i.remaining)}</option>)}</select></label>
      {credit && <label>Open invoice<select className="form-input" disabled={busy} value={invoiceId} onChange={e => {
        setInvoiceId(e.target.value); request.current = crypto.randomUUID()
      }}><option value="">{invoices.length ? 'Choose an invoice' : 'No open invoices for this account'}</option>
        {invoices.map(i => <option key={i.id} value={i.id}>{i.ref} · {tzs(i.remaining)}</option>)}</select></label>}
      {amount > 0 && <button type="button" className="btn btn-primary" disabled={busy} onClick={apply}>Apply {tzs(amount)}</button>}
    </details>}
    {message && <p role="status">{message}</p>}
  </>
}
