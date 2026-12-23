import { useMemo, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { BUSINESS_TYPES, REGIONS, DAR_AREAS, DAR, guessBusinessType, guessLocation } from '../../lib/customerClassification'

/* ═══════════════════════════════════════════════════
   WholesaleClassify
   One screen to give every wholesale customer a business type, a region
   and (in Dar es Salaam) an area.

   Where a customer has nothing saved yet, the boxes open with a SUGGESTION
   worked out from the name and address, shown in amber. A suggestion is not
   saved by itself: only rows with the OK box ticked are saved, so every
   customer is looked at once by a person. Changing a box ticks its row.
   ═══════════════════════════════════════════════════ */

interface Cust {
  id: string; customer_number: string; name: string; company: string; address?: string | null
  business_type?: string | null; region?: string | null; area?: string | null
}
interface Draft { business_type: string; region: string; area: string; ok: boolean; guessed: { type: boolean; region: boolean; area: boolean } }

export default function WholesaleClassify({ customers, onClose, onSaved, showToast }: {
  customers: Cust[]
  onClose: () => void
  onSaved: () => void
  showToast: (msg: string, type?: 'success' | 'error') => void
}) {
  const [onlyUnfinished, setOnlyUnfinished] = useState(true)
  const [saving, setSaving] = useState('')
  const [drafts, setDrafts] = useState<Record<string, Draft>>(() => {
    const d: Record<string, Draft> = {}
    for (const c of customers) {
      const label = c.company || c.name
      const loc = guessLocation(label, c.address)
      const type = c.business_type || guessBusinessType(label)
      const region = c.region || loc.region
      const area = c.area || (region === DAR ? loc.area : '')
      d[c.id] = {
        business_type: type, region, area, ok: false,
        guessed: { type: !c.business_type && !!type, region: !c.region && !!region, area: !c.area && !!area },
      }
    }
    return d
  })

  const unfinished = (c: Cust) => !c.business_type || !c.region
  const shown = useMemo(() => {
    const list = onlyUnfinished ? customers.filter(unfinished) : customers
    // Nothing to suggest first: those need the most thought.
    return [...list].sort((a, b) => {
      const ga = drafts[a.id]?.business_type ? 1 : 0, gb = drafts[b.id]?.business_type ? 1 : 0
      return ga - gb || (a.company || a.name).localeCompare(b.company || b.name)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customers, onlyUnfinished])

  const set = (id: string, patch: Partial<Draft>) => setDrafts(d => {
    const cur = d[id]
    const next = { ...cur, ...patch, ok: patch.ok ?? true }
    if (patch.business_type !== undefined) next.guessed = { ...next.guessed, type: false }
    if (patch.region !== undefined) { next.guessed = { ...next.guessed, region: false, area: false }; if (patch.region !== DAR) next.area = '' }
    if (patch.area !== undefined) next.guessed = { ...next.guessed, area: false }
    return { ...d, [id]: next }
  })

  const ticked = shown.filter(c => drafts[c.id]?.ok)
  const tickAll = (on: boolean) => setDrafts(d => {
    const n = { ...d }
    for (const c of shown) if (n[c.id].business_type || n[c.id].region) n[c.id] = { ...n[c.id], ok: on }
    return n
  })

  const save = async () => {
    if (!ticked.length) { showToast('Tick OK on the rows you have checked', 'error'); return }
    let ok = 0
    const failed: string[] = []
    for (const [i, c] of ticked.entries()) {
      const d = drafts[c.id]
      setSaving(`Saving ${i + 1} of ${ticked.length}...`)
      const { data, error } = await supabase.from('customers')
        .update({ business_type: d.business_type || null, region: d.region || null, area: d.region === DAR ? (d.area || null) : null })
        .eq('id', c.id).select('id')
      if (error || !data?.length) failed.push(`${c.company || c.name} (${error?.message || 'not saved: no permission to edit this customer'})`)
      else ok++
    }
    setSaving('')
    if (failed.length) showToast(`${ok} saved. Not saved: ${failed.join('; ')}`, 'error')
    else showToast(`${ok} customer${ok === 1 ? '' : 's'} classified`)
    onSaved()
  }

  const sel = (guessed: boolean): React.CSSProperties => ({
    fontSize: 12, padding: '6px 8px', width: '100%',
    borderColor: guessed ? '#f59e0b' : undefined, background: guessed ? '#f59e0b10' : undefined,
  })
  const th: React.CSSProperties = { padding: '8px 10px', fontSize: 10, color: 'var(--text3)', textAlign: 'left', fontWeight: 600 }

  return (
    <div className="page">
      <div className="page-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <button className="btn btn-ghost btn-sm" onClick={onClose} disabled={!!saving}>← Back to Customers</button>
          <div>
            <div className="page-title">Classify wholesale customers</div>
            <div className="page-sub">Business type, region and Dar es Salaam area · {customers.filter(unfinished).length} of {customers.length} still to do</div>
          </div>
        </div>
        <div className="page-actions">
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text3)', cursor: 'pointer' }}>
            <input type="checkbox" checked={onlyUnfinished} onChange={e => setOnlyUnfinished(e.target.checked)} /> Only those still to do
          </label>
          <button className="btn btn-ghost btn-sm" onClick={() => tickAll(ticked.length < shown.length)} disabled={!!saving}>
            {ticked.length < shown.length ? 'Tick all shown' : 'Untick all'}
          </button>
          <button className="btn btn-primary btn-sm" onClick={save} disabled={!!saving || !ticked.length}>
            {saving || `Save ${ticked.length} ticked`}
          </button>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 14, padding: '10px 14px', fontSize: 12.5, border: '1px solid #f59e0b66', background: '#f59e0b12' }}>
        <strong>Amber boxes are suggestions</strong> worked out from the customer's name and address. They are not saved until you tick <strong>OK</strong> on the row.
        Correct anything that is wrong (changing a box ticks the row for you), then press Save. Rows left unticked stay as they are.
      </div>

      <div className="card" style={{ padding: 0, overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 860 }}>
          <thead>
            <tr style={{ borderBottom: '1px solid var(--border)' }}>
              <th style={{ ...th, width: 44, textAlign: 'center' }}>OK</th>
              <th style={th}>CUSTOMER</th>
              <th style={{ ...th, width: 190 }}>BUSINESS TYPE</th>
              <th style={{ ...th, width: 180 }}>REGION</th>
              <th style={{ ...th, width: 180 }}>AREA (DAR ONLY)</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr><td colSpan={5} style={{ padding: 28, textAlign: 'center', color: 'var(--text3)', fontSize: 13 }}>Every wholesale customer is classified.</td></tr>
            )}
            {shown.map(c => {
              const d = drafts[c.id]
              return (
                <tr key={c.id} style={{ borderBottom: '1px solid var(--border)', background: d.ok ? 'var(--accent-dim)' : 'transparent' }}>
                  <td style={{ padding: '6px 10px', textAlign: 'center' }}>
                    <input type="checkbox" checked={d.ok} disabled={!!saving} aria-label={`${c.company || c.name} checked and correct`}
                      onChange={e => set(c.id, { ok: e.target.checked })} />
                  </td>
                  <td style={{ padding: '6px 10px' }}>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{c.company || c.name}</div>
                    <div style={{ fontSize: 10.5, color: 'var(--text3)' }}>{c.customer_number}{c.address ? ` · ${c.address}` : ''}</div>
                  </td>
                  <td style={{ padding: '6px 10px' }}>
                    <select className="form-input" style={sel(d.guessed.type)} value={d.business_type} disabled={!!saving}
                      aria-label="Business type" onChange={e => set(c.id, { business_type: e.target.value })}>
                      <option value="">Not set</option>
                      {BUSINESS_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                    </select>
                  </td>
                  <td style={{ padding: '6px 10px' }}>
                    <select className="form-input" style={sel(d.guessed.region)} value={d.region} disabled={!!saving}
                      aria-label="Region" onChange={e => set(c.id, { region: e.target.value })}>
                      <option value="">Not set</option>
                      {REGIONS.map(r => <option key={r} value={r}>{r}</option>)}
                    </select>
                  </td>
                  <td style={{ padding: '6px 10px' }}>
                    {d.region === DAR ? (
                      <select className="form-input" style={sel(d.guessed.area)} value={d.area} disabled={!!saving}
                        aria-label="Area in Dar es Salaam" onChange={e => set(c.id, { area: e.target.value })}>
                        <option value="">Not set</option>
                        {DAR_AREAS.map(a => <option key={a} value={a}>{a}</option>)}
                      </select>
                    ) : <span style={{ fontSize: 11, color: 'var(--text3)' }}>—</span>}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
