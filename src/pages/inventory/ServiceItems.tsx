// Services tab of the Inventory page.
//
// A service (e.g. Delivery) is something charged on a sales invoice that is not
// stock. Services live in their own table (service_items), never in products,
// so stock value, reorder alerts, counts, transfers and the shop website never
// see them. Each service names the account its money goes to:
//   - Delivery & Shipping Float (2085): money passed on to a rider. Not income.
//   - a revenue account: money Malkia earns.
import { useEffect, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { useAuth } from '../../lib/useAuth'
import { tzs, getPostedBy } from '../../lib/utils'

interface Account { id: string; code: string; name: string; type: string }
interface Service {
  id: string; code: string; name: string; default_price: number
  account_id: string; is_active: boolean
  accounts: { code: string; name: string; type: string } | null
}
interface FormState { id: string | null; name: string; price: string; accountId: string }

const errText = (e: unknown) =>
  (e && typeof e === 'object' && 'message' in e && typeof (e as any).message === 'string') ? (e as any).message : String(e)

const accountLabel = (a: { code: string; name: string; type: string }) =>
  a.type === 'revenue' ? `${a.code} ${a.name} · income` : `${a.code} ${a.name} · passed on, not income`

export default function ServiceItems({ onToast }: { onToast: (msg: string, type?: 'success' | 'error') => void }) {
  const { can } = useAuth()
  // The account decides where the money lands in the books, so setting up a
  // service needs accounting access as well as inventory access.
  const canManage = can('inventory.edit') && can('accounting.view')
  const [services, setServices] = useState<Service[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [loading, setLoading] = useState(true)
  const [form, setForm] = useState<FormState | null>(null)
  const [saving, setSaving] = useState(false)

  const load = async () => {
    setLoading(true)
    const [{ data: sv, error: svErr }, { data: acc }] = await Promise.all([
      supabase.from('service_items').select('id, code, name, default_price, account_id, is_active, accounts(code, name, type)').order('code'),
      supabase.from('accounts').select('id, code, name, type, is_active, allow_direct_posting').order('code'),
    ])
    if (svErr) onToast(`Could not load services: ${svErr.message}`, 'error')
    setServices((sv || []) as unknown as Service[])
    setAccounts(((acc || []) as any[])
      .filter(a => a.is_active !== false && (a.code === '2085' || (a.type === 'revenue' && a.allow_direct_posting !== false)))
      .map(a => ({ id: a.id, code: a.code, name: a.name, type: a.type })))
    setLoading(false)
  }
  useEffect(() => { load() }, [])   // eslint-disable-line react-hooks/exhaustive-deps

  const floatAccount = accounts.find(a => a.code === '2085')

  const openAdd = () => setForm({ id: null, name: '', price: '', accountId: floatAccount?.id || '' })
  const openEdit = (s: Service) => setForm({ id: s.id, name: s.name, price: s.default_price ? String(s.default_price) : '', accountId: s.account_id })

  const save = async () => {
    if (!form) return
    const name = form.name.trim()
    const price = parseFloat(form.price || '0') || 0
    if (!name) { onToast('Give the service a name', 'error'); return }
    if (price < 0) { onToast('Price cannot be negative', 'error'); return }
    if (!form.accountId) { onToast('Choose where the money goes', 'error'); return }
    if (services.some(s => s.id !== form.id && s.name.trim().toLowerCase() === name.toLowerCase())) {
      onToast(`A service called "${name}" already exists`, 'error'); return
    }
    setSaving(true)
    try {
      if (form.id) {
        const { error } = await supabase.from('service_items')
          .update({ name, default_price: price, account_id: form.accountId }).eq('id', form.id)
        if (error) throw error
        onToast(`${name} updated`)
      } else {
        const nextNo = services.reduce((m, s) => Math.max(m, parseInt(s.code.replace(/\D/g, ''), 10) || 0), 0) + 1
        const { error } = await supabase.from('service_items').insert({
          code: `SVC-${String(nextNo).padStart(3, '0')}`, name, default_price: price,
          account_id: form.accountId, created_by: getPostedBy(),
        })
        if (error) throw error
        onToast(`${name} added. It can now be picked on a sales invoice.`)
      }
      setForm(null)
      await load()
    } catch (e) {
      onToast(`Could not save the service: ${errText(e)}`, 'error')
    } finally { setSaving(false) }
  }

  const toggle = async (s: Service) => {
    const { error } = await supabase.from('service_items').update({ is_active: !s.is_active }).eq('id', s.id)
    if (error) { onToast(`Could not change ${s.name}: ${error.message}`, 'error'); return }
    onToast(s.is_active ? `${s.name} switched off. It can no longer be picked on new invoices.` : `${s.name} switched on`)
    load()
  }

  return (
    <div className="card">
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap', marginBottom: 14 }}>
        <div style={{ minWidth: 0, flex: 1 }}>
          <div style={{ fontSize: 14, fontWeight: 700 }}>Services</div>
          <div style={{ fontSize: 12, color: 'var(--text3)', marginTop: 3, lineHeight: 1.5 }}>
            Things you charge on a sales invoice that are not stock, such as Delivery. They are picked in the
            invoice lines like a product, but no stock is checked or taken out.
          </div>
        </div>
        {canManage && !form && (
          <button className="btn btn-primary btn-sm" onClick={openAdd}>+ Add service</button>
        )}
      </div>

      {form && (
        <div style={{ border: '1px solid var(--accent)', borderRadius: 10, padding: 14, marginBottom: 14, background: 'var(--surface2)' }}>
          <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 10 }}>{form.id ? 'Edit service' : 'New service'}</div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 200px), 1fr))', gap: 10 }}>
            <label style={{ fontSize: 11, color: 'var(--text3)' }}>Name
              <input className="form-input" style={{ width: '100%', marginTop: 4 }} value={form.name} autoFocus
                placeholder="e.g. Delivery" onChange={e => setForm({ ...form, name: e.target.value })} />
            </label>
            <label style={{ fontSize: 11, color: 'var(--text3)' }}>Usual price (TZS)
              <input className="form-input" type="number" min={0} style={{ width: '100%', marginTop: 4, fontFamily: 'var(--mono)' }}
                value={form.price} placeholder="0 = type it on each invoice"
                onChange={e => setForm({ ...form, price: e.target.value })} />
            </label>
            <label style={{ fontSize: 11, color: 'var(--text3)' }}>Where the money goes
              <select className="form-input" style={{ width: '100%', marginTop: 4 }} value={form.accountId}
                onChange={e => setForm({ ...form, accountId: e.target.value })}>
                <option value="">Choose…</option>
                {accounts.map(a => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
              </select>
            </label>
          </div>
          <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 8, lineHeight: 1.5 }}>
            Delivery money is passed on to the rider, so it goes to the Delivery &amp; Shipping Float and is not counted as sales.
            Choose an income account only for a service Malkia itself earns from.
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 12 }}>
            <button className="btn btn-ghost btn-sm" onClick={() => setForm(null)} disabled={saving}>Cancel</button>
            <button className="btn btn-primary btn-sm" onClick={save} disabled={saving}>{saving ? 'Saving…' : form.id ? 'Save changes' : 'Add service'}</button>
          </div>
        </div>
      )}

      {loading ? (
        <div style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)' }}>Loading services…</div>
      ) : services.length === 0 ? (
        <div style={{ textAlign: 'center', padding: '30px 0', color: 'var(--text3)', fontSize: 13 }}>No services yet.</div>
      ) : (
        <div style={{ display: 'grid', gap: 8 }}>
          {services.map(s => (
            <div key={s.id} style={{
              display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap',
              border: '1px solid var(--border)', borderRadius: 10, padding: '10px 12px',
              opacity: s.is_active ? 1 : 0.55,
            }}>
              <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                <div style={{ fontSize: 13, fontWeight: 700 }}>
                  {s.name}
                  {!s.is_active && <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 600, color: 'var(--text3)' }}>SWITCHED OFF</span>}
                </div>
                <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 3 }}>
                  {s.code} · {s.accounts ? accountLabel(s.accounts) : 'no account set'}
                </div>
              </div>
              <div style={{ fontFamily: 'var(--mono)', fontSize: 13, fontWeight: 700, whiteSpace: 'nowrap' }}>
                {s.default_price > 0 ? tzs(s.default_price) : <span style={{ color: 'var(--text3)', fontWeight: 500 }}>Typed on invoice</span>}
              </div>
              {canManage && (
                <div style={{ display: 'flex', gap: 6 }}>
                  <button className="btn btn-ghost btn-sm" onClick={() => openEdit(s)}>Edit</button>
                  <button className="btn btn-ghost btn-sm" onClick={() => toggle(s)}>{s.is_active ? 'Switch off' : 'Switch on'}</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {!canManage && (
        <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 12 }}>
          Adding or changing a service needs inventory edit and accounting access.
        </div>
      )}
    </div>
  )
}
