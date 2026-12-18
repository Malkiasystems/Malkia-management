// Payment matching for one customer.
//
// "Matching" is which invoices each payment or credit note has been used on.
// It never changes what the customer owes. It only decides which invoices
// count as paid, and so which ones show as unpaid or past due.
//
// The system matches by itself (receipts as staff choose at posting, credit
// notes and leftover credit oldest invoice first). This window is for putting
// it right afterwards: undo a match, match an unused payment to the correct
// invoice, or rebuild the whole customer oldest first.
import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { tzs } from '../lib/utils'

interface Credit { id: string; ref: string; type: string; date: string; amount: number; unused: number }
interface Invoice { id: string; ref: string; type: string; date: string; due: string | null; amount: number; unpaid: number }
interface Match {
  id: string; amount: number; at: string; source: string; by: string
  credit_ref: string; credit_type: string; credit_date: string; invoice_ref: string; invoice_date: string
}
interface Data { balance: number; can_change: boolean; credits: Credit[]; invoices: Invoice[]; matches: Match[]; unrecorded: number }

const errText = (e: unknown) =>
  (e && typeof e === 'object' && 'message' in e && typeof (e as any).message === 'string') ? (e as any).message : String(e)
const day = (d: string | null) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : ''
const kind = (t: string) => t === 'credit_note' ? 'Credit note' : t === 'receipt' ? 'Payment' : t
const how = (s: string) => s === 'auto' ? 'automatic' : s === 'rebuild' ? 'rebuild' : s === 'receipt' ? 'chosen at receipt' : 'by hand'

export default function CustomerMatching({ customerId, customerName, onClose, onChanged }: {
  customerId: string; customerName: string; onClose: () => void; onChanged: () => void
}) {
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState<Record<string, string>>({})   // credit id -> invoice id
  const [confirmRebuild, setConfirmRebuild] = useState(false)

  const load = async () => {
    const { data: d, error: e } = await supabase.rpc('ar_matching', { p_customer: customerId })
    if (e) { setError(errText(e)); return }
    setError('')
    setData(d as Data)
  }
  useEffect(() => { load() }, [customerId])   // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (label: string, fn: () => PromiseLike<{ error: unknown }>) => {
    if (busy) return
    setBusy(true); setNote('')
    try {
      const { error: e } = await fn()
      if (e) throw e
      setNote(label)
      await load()
      onChanged()
    } catch (e) {
      setNote('')
      setError(errText(e))
    } finally { setBusy(false) }
  }

  const unmatch = (m: Match) => run(
    `Undone: ${tzs(m.amount)} from ${m.credit_ref} is unused again and ${m.invoice_ref} is reopened.`,
    () => supabase.rpc('ar_unmatch', { p_application: m.id }))

  const match = (c: Credit) => {
    const inv = data?.invoices.find(i => i.id === target[c.id])
    if (!inv) return
    const amt = Math.min(c.unused, inv.unpaid)
    return run(`Matched ${tzs(amt)} from ${c.ref} to ${inv.ref}.`,
      () => supabase.rpc('ar_match', { p_credit: c.id, p_invoice: inv.id, p_amount: amt }))
  }

  const rebuild = () => {
    setConfirmRebuild(false)
    return run('Matching rebuilt, oldest invoice first.', () => supabase.rpc('ar_rebuild_matching', { p_customer: customerId }))
  }

  const unpaid = data ? data.invoices.reduce((s, i) => s + i.unpaid, 0) : 0
  const unused = data ? data.credits.reduce((s, c) => s + c.unused, 0) : 0
  const canChange = !!data?.can_change

  const box: React.CSSProperties = { border: '1px solid var(--border)', borderRadius: 10, padding: '10px 12px' }
  const head: React.CSSProperties = { fontSize: 11, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--text3)', margin: '18px 0 8px' }

  return (
    <div role="dialog" aria-modal="true" aria-label={`Payment matching for ${customerName}`}
      style={{ position: 'fixed', inset: 0, zIndex: 1100, background: 'rgba(0,0,0,.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 12 }}
      onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div style={{ background: 'var(--surface)', borderRadius: 14, width: 'min(760px, 100%)', maxHeight: 'min(90vh, calc(100dvh - 24px))', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ padding: '14px 18px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start' }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 15, fontWeight: 800 }}>Payment matching</div>
            <div style={{ fontSize: 12, color: 'var(--text3)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{customerName}</div>
          </div>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>Close</button>
        </div>

        <div style={{ padding: '14px 18px', overflowY: 'auto', flex: 1, minHeight: 0 }}>
          <div style={{ fontSize: 12, color: 'var(--text3)', lineHeight: 1.5 }}>
            This shows which invoices each payment or credit note was used on. Changing it never changes what the customer owes.
            It only changes which invoices count as paid.
          </div>

          {error && <div role="alert" style={{ marginTop: 12, padding: '10px 12px', borderRadius: 10, background: 'rgba(239,68,68,.10)', border: '1px solid var(--red)', fontSize: 12 }}>{error}</div>}
          {note && <div role="status" style={{ marginTop: 12, padding: '10px 12px', borderRadius: 10, background: 'rgba(34,197,94,.10)', border: '1px solid var(--green)', fontSize: 12 }}>{note}</div>}

          {!data && !error && <div style={{ padding: '30px 0', textAlign: 'center', color: 'var(--text3)' }}>Loading…</div>}

          {data && <>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 8, marginTop: 14 }}>
              {([['Owes', data.balance], ['Unpaid invoices', unpaid], ['Unused credit', unused]] as const).map(([l, v]) => (
                <div key={l} style={box}>
                  <div style={{ fontSize: 10, color: 'var(--text3)' }}>{l}</div>
                  <div style={{ fontSize: 14, fontWeight: 800, fontFamily: 'var(--mono)', marginTop: 3, overflow: 'hidden', textOverflow: 'ellipsis' }}>{tzs(v)}</div>
                </div>
              ))}
            </div>

            <div style={head}>Unused payments and credits ({data.credits.length})</div>
            {data.credits.length === 0
              ? <div style={{ fontSize: 12, color: 'var(--text3)' }}>None. Every payment and credit note is fully used.</div>
              : <div style={{ display: 'grid', gap: 8 }}>
                  {data.credits.map(c => {
                    const inv = data.invoices.find(i => i.id === target[c.id])
                    return (
                      <div key={c.id} style={box}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                          <div style={{ fontSize: 13, fontWeight: 700 }}>{kind(c.type)} {c.ref} <span style={{ fontWeight: 500, color: 'var(--text3)', fontSize: 11 }}>· {day(c.date)}</span></div>
                          <div style={{ fontFamily: 'var(--mono)', fontSize: 13, fontWeight: 700 }}>{tzs(c.unused)} unused</div>
                        </div>
                        {canChange && data.invoices.length > 0 && (
                          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                            <select className="form-input" style={{ flex: '1 1 220px', minWidth: 0 }} aria-label={`Invoice to match ${c.ref} to`}
                              value={target[c.id] || ''} onChange={e => setTarget({ ...target, [c.id]: e.target.value })}>
                              <option value="">Match to an invoice…</option>
                              {data.invoices.map(i => <option key={i.id} value={i.id}>{i.ref} · {tzs(i.unpaid)} unpaid{i.due ? ` · due ${day(i.due)}` : ''}</option>)}
                            </select>
                            <button className="btn btn-primary btn-sm" disabled={!inv || busy} onClick={() => match(c)}>
                              {inv ? `Match ${tzs(Math.min(c.unused, inv.unpaid))}` : 'Match'}
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>}

            <div style={head}>Unpaid invoices ({data.invoices.length})</div>
            {data.invoices.length === 0
              ? <div style={{ fontSize: 12, color: 'var(--text3)' }}>None.</div>
              : <div style={{ display: 'grid', gap: 6 }}>
                  {data.invoices.map(i => (
                    <div key={i.id} style={{ ...box, display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', fontSize: 12 }}>
                      <span><b>{i.ref}</b> <span style={{ color: 'var(--text3)' }}>· {day(i.date)}{i.due ? ` · due ${day(i.due)}` : ''}</span></span>
                      <span style={{ fontFamily: 'var(--mono)' }}>{tzs(i.unpaid)} of {tzs(i.amount)}</span>
                    </div>
                  ))}
                </div>}

            <div style={head}>Matches on record ({data.matches.length})</div>
            {data.matches.length === 0
              ? <div style={{ fontSize: 12, color: 'var(--text3)' }}>No matches on record yet.</div>
              : <div style={{ display: 'grid', gap: 6 }}>
                  {data.matches.map(m => (
                    <div key={m.id} style={{ ...box, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
                      <div style={{ flex: '1 1 240px', minWidth: 0, fontSize: 12 }}>
                        <div><b>{m.credit_ref}</b> → <b>{m.invoice_ref}</b></div>
                        <div style={{ color: 'var(--text3)', fontSize: 11, marginTop: 2 }}>{kind(m.credit_type)} of {day(m.credit_date)} · {how(m.source)} · {m.by} · {day(m.at)}</div>
                      </div>
                      <div style={{ fontFamily: 'var(--mono)', fontSize: 13, fontWeight: 700 }}>{tzs(m.amount)}</div>
                      {canChange && <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => unmatch(m)}>Unmatch</button>}
                    </div>
                  ))}
                </div>}

            {data.unrecorded > 0 && (
              <div style={{ marginTop: 14, fontSize: 12, color: 'var(--text3)', lineHeight: 1.5 }}>
                {data.unrecorded} older payment{data.unrecorded === 1 ? '' : 's'} for this customer kept no record of which invoice {data.unrecorded === 1 ? 'it' : 'they'} paid,
                so {data.unrecorded === 1 ? 'it' : 'they'} cannot be unmatched one by one. Rebuild matching makes everything adjustable.
              </div>
            )}

            {canChange && (
              <div style={{ ...box, marginTop: 16 }}>
                <div style={{ fontSize: 13, fontWeight: 700 }}>Rebuild matching</div>
                <div style={{ fontSize: 12, color: 'var(--text3)', marginTop: 4, lineHeight: 1.5 }}>
                  Clears all matching for this customer and redoes it: each credit note to its own invoice first, then every payment to the oldest unpaid invoice.
                  Use it when the matching is wrong and cannot be fixed one match at a time. If an older invoice was deliberately left unpaid, it will be paid off first.
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                  {!confirmRebuild
                    ? <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setConfirmRebuild(true)}>Rebuild matching…</button>
                    : <>
                        <button className="btn btn-primary btn-sm" disabled={busy} onClick={rebuild}>Yes, rebuild oldest first</button>
                        <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setConfirmRebuild(false)}>Cancel</button>
                      </>}
                </div>
              </div>
            )}
            {!canChange && <div style={{ marginTop: 14, fontSize: 11, color: 'var(--text3)' }}>Changing matching needs the receipts permission.</div>}
          </>}
        </div>
      </div>
    </div>
  )
}
