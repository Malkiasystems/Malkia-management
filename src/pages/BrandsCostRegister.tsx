import { useEffect, useState, type FormEvent } from 'react'
import { supabase } from '../lib/supabase'
import { today, tzs } from '../lib/utils'

interface Lot {
  product_id: string
  source_ref: string
  received_on: string
  packs: number
  landed_value: number
  returned: boolean
}
interface Props {
  products: {product_id: string; product_name: string}[]
  canManage: boolean
  onSave: () => void
}

export function BrandsCostRegister({products, canManage, onSave}: Props) {
  const blank = () => ({ product_id: '', source_ref: '', received_on: today(), packs: '', landed_value: '', returned: false })
  const [form, setForm] = useState(blank)
  const [rows,setRows] = useState<Lot[]>([])
  const [editing,setEditing] = useState<Lot | null>(null)
  const [busy,setBusy] = useState(false)
  const [message,setMessage] = useState('')
  const [revision,setRevision] = useState(0)
  useEffect(() => {
    let current = true
    supabase.from('brands_stock_costs').select('*').order('received_on', {ascending:false})
      .then(({data,error}) => {
        if (!current) return
        if (error) setMessage(error.message)
        else setRows(data as Lot[])
      })
    return () => {current=false}
  }, [revision])

  async function save(event: FormEvent) {
    event.preventDefault()
    if (busy || !canManage) return
    const row: Lot = {...form, source_ref:form.source_ref.trim().toUpperCase(), packs:Number(form.packs), landed_value:Number(form.landed_value)}
    if (!row.source_ref || !row.product_id || row.packs<=0 || row.landed_value<=0) return
    setBusy(true)
    try {
      const result = editing
        ? await supabase.from('brands_stock_costs').update(row).eq('product_id',editing.product_id)
          .eq('source_ref',editing.source_ref).eq('received_on',editing.received_on).eq('landed_value',editing.landed_value)
          .eq('packs',editing.packs).eq('returned',editing.returned).select('source_ref').single()
        : await supabase.from('brands_stock_costs').insert(row)
      if (result.error) throw result.error
      setEditing(null); setForm(blank()); setRevision(value=>value+1); setMessage('Confirmed cost saved.'); onSave()
    } catch(error) { setMessage((error as {message?:string}).message || 'Could not save cost.') }
    finally { setBusy(false) }
  }
  return <section className="card" style={{marginTop:16}}>
    <h2>Brands landed costs</h2>
    <p>Record the confirmed goods cost, freight and duties allocated to each product in a shipment. Enter quantities in the same units as the catalogue. Costs are charged to sales oldest shipment first.</p>
    {canManage && <form onSubmit={save} style={{display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(180px,1fr))',gap:12}}>
      <label>Product<select className="form-input" required disabled={!!editing} value={form.product_id} onChange={e=>setForm({...form,product_id:e.target.value})}>
        <option value="">Choose product</option>{products.map(p=><option key={p.product_id} value={p.product_id}>{p.product_name}</option>)}</select></label>
      <label>Shipment or return reference<input className="form-input" required disabled={!!editing} value={form.source_ref} onChange={e=>setForm({...form,source_ref:e.target.value})}/></label>
      <label>Date received<input className="form-input" type="date" required min="2026-12-04" value={form.received_on} onChange={e=>setForm({...form,received_on:e.target.value})}/></label>
      <label>Quantity in catalogue units<input className="form-input" type="number" min="0.001" step="0.001" required value={form.packs} onChange={e=>setForm({...form,packs:e.target.value})}/></label>
      <label>Total landed cost for this product (TZS)<input className="form-input" type="number" min="0.01" step="0.01" required value={form.landed_value} onChange={e=>setForm({...form,landed_value:e.target.value})}/></label>
      <label><input type="checkbox" checked={form.returned} onChange={e=>setForm({...form,returned:e.target.checked})}/> Returned stock at original cost</label>
      {form.returned && <p>Use the posted purchase return reference, date and total returned quantity for this product.</p>}
      <button className="btn btn-primary" disabled={busy}>{editing ? 'Save correction' : 'Save confirmed cost'}</button>
      {editing && <button type="button" className="btn" onClick={()=>{setEditing(null);setForm(blank())}}>Cancel</button>}
    </form>}
    {message && <p role="status">{message}</p>}
    {rows.length>0 && <table className="tbl"><thead><tr><th>Reference</th><th>Product</th><th>Date</th><th>Units</th><th>Total cost</th><th></th></tr></thead>
      <tbody>{rows.map(l=><tr key={l.product_id+l.source_ref}><td>{l.source_ref}</td><td>{products.find(p=>p.product_id===l.product_id)?.product_name || 'Unselected product'}</td>
      <td>{l.received_on}</td><td>{l.packs}</td><td>{tzs(l.landed_value)}</td><td>{canManage && <button className="btn btn-sm" onClick={()=>{setEditing(l);setForm({...l,packs:String(l.packs),landed_value:String(l.landed_value)})}}>Edit cost</button>}</td></tr>)}</tbody></table>}
  </section>
}
