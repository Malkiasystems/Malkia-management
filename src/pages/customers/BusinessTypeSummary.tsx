import { useMemo, useState } from 'react'
import { BUSINESS_TYPES } from '../../lib/customerClassification'

/* ═══════════════════════════════════════════════════
   BusinessTypeSummary
   The follow-up view for wholesale customers, one row per business type:
   how many there are, how many are still buying, how many have gone quiet,
   and what they owe. Click a row to filter the list to that type.

   "Buying" = a purchase in the last 60 days. "Quiet" = bought before, but
   not in the last 60 days. Built from what the customer list already has
   (last purchase date and balance), so it costs no extra loading.
   ═══════════════════════════════════════════════════ */

const QUIET_AFTER_DAYS = 60
const OPEN_KEY = 'malkia.customers.typeSummaryOpen'

interface Row { business_type?: string | null; last_purchase_date?: string | null; balance?: number | null }

export default function BusinessTypeSummary({ customers, active, onPick, tzs }: {
  customers: Row[]
  /** The business-type filter now applied: a type value, 'none' or 'all'. */
  active: string
  onPick: (value: string) => void
  tzs: (n: number) => string
}) {
  const [open, setOpen] = useState(() => { try { return localStorage.getItem(OPEN_KEY) !== '0' } catch { return true } })
  const toggle = () => setOpen(o => { try { localStorage.setItem(OPEN_KEY, o ? '0' : '1') } catch { /* private mode */ } return !o })

  const rows = useMemo(() => {
    const cutoff = Date.now() - QUIET_AFTER_DAYS * 86400000
    const groups = [...BUSINESS_TYPES.map(t => ({ value: t.value as string, label: t.label as string })), { value: 'none', label: 'Not set yet' }]
    return groups.map(g => {
      const list = customers.filter(c => g.value === 'none' ? !c.business_type : c.business_type === g.value)
      let buying = 0, quiet = 0, never = 0, owed = 0
      for (const c of list) {
        owed += Math.max(0, Number(c.balance) || 0)
        if (!c.last_purchase_date) never++
        else if (new Date(c.last_purchase_date).getTime() >= cutoff) buying++
        else quiet++
      }
      return { ...g, total: list.length, buying, quiet, never, owed }
    }).filter(r => r.total > 0 || r.value !== 'none')
  }, [customers])

  const th: React.CSSProperties = { padding: '7px 10px', fontSize: 10, color: 'var(--text3)', fontWeight: 600, textAlign: 'right', whiteSpace: 'nowrap' }
  const td: React.CSSProperties = { padding: '7px 10px', fontSize: 12, textAlign: 'right', fontFamily: 'var(--mono)' }

  return (
    <div className="card" style={{ marginBottom: 14, padding: open ? '12px 14px' : '8px 14px' }}>
      <button type="button" onClick={toggle} aria-expanded={open}
        style={{ all: 'unset', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
        <svg width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
          <rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>
        </svg>
        <span style={{ fontWeight: 700, fontSize: 13 }}>Customers by business type</span>
        <span style={{ fontSize: 11, color: 'var(--text3)' }}>Buying = bought in the last {QUIET_AFTER_DAYS} days. Click a row to filter.</span>
        <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--text3)' }}>{open ? 'Hide' : 'Show'}</span>
      </button>
      {open && (
        <div style={{ overflowX: 'auto', marginTop: 8 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--border)' }}>
                <th style={{ ...th, textAlign: 'left' }}>BUSINESS TYPE</th>
                <th style={th}>CUSTOMERS</th>
                <th style={{ ...th, color: '#16a34a' }}>BUYING</th>
                <th style={{ ...th, color: '#f59e0b' }}>GONE QUIET</th>
                <th style={th}>NEVER BOUGHT</th>
                <th style={th}>THEY OWE</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => {
                const on = active === r.value
                return (
                  <tr key={r.value} onClick={() => onPick(on ? 'all' : r.value)}
                    style={{ cursor: 'pointer', borderBottom: '1px solid var(--border)', background: on ? 'var(--accent-dim)' : 'transparent', opacity: r.total === 0 ? 0.55 : 1 }}>
                    <td style={{ ...td, textAlign: 'left', fontFamily: 'inherit', fontWeight: 600, color: r.value === 'none' ? '#f59e0b' : 'var(--text)' }}>{r.label}</td>
                    <td style={{ ...td, fontWeight: 700 }}>{r.total}</td>
                    <td style={{ ...td, color: r.buying ? '#16a34a' : 'var(--text3)' }}>{r.buying}</td>
                    <td style={{ ...td, color: r.quiet ? '#f59e0b' : 'var(--text3)' }}>{r.quiet}</td>
                    <td style={{ ...td, color: 'var(--text3)' }}>{r.never}</td>
                    <td style={{ ...td, color: r.owed > 0 ? 'var(--red)' : 'var(--text3)' }}>{r.owed > 0 ? tzs(r.owed) : '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
