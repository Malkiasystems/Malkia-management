import { useEffect, useState } from 'react'
import { supabase } from '../lib/supabase'
import { tzs } from '../lib/utils'

type Contribution = { investor: string; share_class: string | null; subscribed_shares: number; price_per_share: number; cash_paid: number; noncash_paid: number; note: string }
type Shipment = { shipment: string; as_of: string; contents: string; paid: number; supplier_due: number | null; freight_estimate: number | null; customs_low: number | null; customs_high: number | null; note: string }
type Opening = { kind: string; amount: number }
interface Overview { holders: Contribution[]; shipments: Shipment[]; opening: Opening[] }

export default function BrandsHubOverview({ revision, openReports }: { revision: number; openReports: () => void }) {
  const [data, setData] = useState<Overview | null>(null)
  const [error, setError] = useState(false)
  useEffect(() => {
    let active = true
    setData(null)
    setError(false)
    async function load() {
      const [holders, shipments, opening] = await Promise.all([
        supabase.from('brands_investor_contributions').select('*').order('noncash_paid',{ascending:false}).order('investor'),
        supabase.from('brands_shipment_updates').select('*').order('shipment'),
        supabase.from('brands_opening_figures').select('kind,amount'),
      ])
      if (!active) return
      if (holders.error || shipments.error || opening.error || !holders.data?.length || !opening.data?.length) { setError(true); return }
      setData({holders: holders.data, shipments: shipments.data || [], opening: opening.data})
    }
    load().catch(() => { if (active) setError(true) })
    return () => {active = false}
  }, [revision])
  if (!data) return <p className="card" role="status">{error ? 'Brands figures could not be loaded. Use Refresh to try again.' : 'Loading Brands figures…'}</p>

  const { holders, shipments, opening } = data
  const paid = (h: Contribution) => Number(h.cash_paid) + Number(h.noncash_paid)
  const subscribed = (h: Contribution) => Number(h.subscribed_shares) * Number(h.price_per_share)
  const committed = holders.reduce((n,h) => n+subscribed(h),0)
  const cash = holders.reduce((n,h) => n+Number(h.cash_paid),0)
  const noncash = holders.reduce((n,h) => n+Number(h.noncash_paid),0)
  const totalPaid = cash+noncash
  const total = (kind: string) => opening.filter(r=>r.kind===kind).reduce((n,r)=>n+Number(r.amount),0)
  const gross = total('revenue')-total('cogs')
  const grid = { display:'grid', gridTemplateColumns:'repeat(auto-fit,minmax(165px,1fr))', gap:12, marginBottom:18 }
  return <>
    <div style={grid}>
      {[
        ['Subscribed capital',tzs(committed)], ['Paid contributions',tzs(totalPaid)],
        ['Subscriptions outstanding',tzs(committed-totalPaid)], ['Contributors',String(holders.length)],
      ].map(([label,value]) => <div className="card" key={label}><div className="stat-label">{label}</div><strong className="td-mono">{value}</strong></div>)}
    </div>
    <section className="card" style={{marginBottom:16}}>
      <h2 className="card-title">Malkia Brands Ltd · Share contributions</h2>
      <p>{tzs(cash)} cash and {tzs(noncash)} in brand, intellectual property and market development.</p>
      <div className="table-wrap"><table><thead><tr><th>Contributor</th><th>Class</th><th>Subscribed shares</th><th>Shares covered by payment</th><th>Paid (TZS)</th><th>Outstanding (TZS)</th><th>Share of paid capital</th></tr></thead>
        <tbody>{holders.map(h => <tr key={h.investor}><td>{h.investor}{h.note && <div style={{fontSize:11,color:'var(--text3)'}}>{h.note}</div>}</td><td>{h.share_class || 'To confirm'}</td>
        <td>{h.subscribed_shares}</td><td>{Math.floor(paid(h)/h.price_per_share)}</td><td>{paid(h).toLocaleString()}</td>
        <td>{(subscribed(h)-paid(h)).toLocaleString()}</td><td>{totalPaid ? (100*paid(h)/totalPaid).toFixed(2)+'%' : '—'}</td></tr>)}</tbody></table></div>
      <p><strong>Payment deadline · 31 December 2026.</strong> Management will reconcile payments and issue certificates for the fully paid shares.</p>
    </section>
    <section className="card" style={{marginBottom:16}}>
      <h2 className="card-title">First shipment · through 4 December 2026</h2>
      <div style={grid}>{[['Sales',total('revenue')],['Cost of goods sold',total('cogs')],['Gross profit',gross],['Operating expenses',total('expense')],['Profit before depreciation and tax',gross-total('expense')]].map(([label,value])=><div key={label}><div className="stat-label">{label}</div><strong className="td-mono">{tzs(Number(value))}</strong></div>)}</div>
      <button type="button" className="btn btn-sm" onClick={openReports}>Open investor report</button>
    </section>
    <section className="card"><h2 className="card-title">Shipments in transit</h2>
      {shipments.map(s => <div key={s.shipment} style={{padding:'10px 0',borderTop:'1px solid var(--border)'}}>
        <strong>{s.shipment}</strong><p>{s.contents}</p><p>Paid {tzs(s.paid)}{s.supplier_due!==null && ' · Supplier balance '+tzs(s.supplier_due)}</p>
        {s.freight_estimate!==null && s.customs_low!==null && s.customs_high!==null && s.supplier_due!==null && <p>Estimated freight {tzs(s.freight_estimate)} · Customs {tzs(s.customs_low)}–{tzs(s.customs_high)} · Total still to pay {tzs(s.supplier_due+s.freight_estimate+s.customs_low)}–{tzs(s.supplier_due+s.freight_estimate+s.customs_high)}</p>}
        <small>{s.note} Shipment update as of {s.as_of}.</small></div>)}
    </section>
  </>
}
