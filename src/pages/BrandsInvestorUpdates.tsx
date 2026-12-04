import { useEffect, useState, type FormEvent } from 'react'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/useAuth'
import { today, tzs } from '../lib/utils'

const categories = [
  ['external-sale', 'External sale'],
  ['intercompany-sale', 'Sale from Brands to Maternity'],
  ['cost-of-sales', 'Cost of goods sold'],
  ['operating-expense', 'Operating expense'],
  ['inventory', 'Inventory or supplier deposit'],
  ['asset', 'Fixed asset purchase'],
] as const

type Category = typeof categories[number][0]
type Attribution = 'brands' | 'maternity' | 'shared' | 'review'
type Audience = 'shareholders' | 'prospects'
const expenseChannels = { wholesale: 'Wholesale', retail: 'Retail', shared: 'Shared', unclassified: 'Unclassified' } as const
const expensePayers = { brands: 'Malkia Brands', maternity: 'Malkia Maternity', unrecorded: 'Unrecorded' } as const
type ExpenseChannel = keyof typeof expenseChannels
type ExpensePayer = keyof typeof expensePayers

interface Entry {
  reference: string
  date: string
  category: Category
  attribution: Attribution
  amount: string
  brandsAmount: string
  note: string
  channel: ExpenseChannel
  payer: ExpensePayer
  rechargeSettled: boolean
}

const emptyEntry = (date: string): Entry => ({
  reference: '', date, category: 'external-sale', attribution: 'review',
  amount: '', brandsAmount: '', note: '', channel: 'unclassified', payer: 'unrecorded', rechargeSettled: false,
})

const money = (value: string) => value.trim() === '' ? null : Number(value)
const label = (category: Category) => categories.find(([key]) => key === category)?.[1]
const validAmount = (value: number | null): value is number => value !== null && Number.isSafeInteger(value)
const isExpense = (category: Category) => category === 'cost-of-sales' || category === 'operating-expense'
const brandsAmount = (entry: Entry) => entry.attribution === 'brands' ? Number(entry.amount)
  : entry.attribution === 'shared' ? Number(entry.brandsAmount) : 0

const isBrandsRecharge = (entry: Entry) => isExpense(entry.category)
  && entry.payer === 'maternity' && (entry.attribution === 'brands' || entry.attribution === 'shared')

const dividendStatuses = ['Unrecorded', 'Not declared', 'Declared, unpaid', 'Partially paid', 'Paid'] as const

interface ProductActivity {
  product_id: string
  product_name: string
  sku: string
  included: boolean
  receipt_date: string | null
  units: number
  resale_value: number
}

export default function BrandsInvestorUpdates() {
  const { can } = useAuth()
  const [productSearch, setProductSearch] = useState('')
  const [savingProduct, setSavingProduct] = useState(false)
  const [productError, setProductError] = useState('')
  const [activity, setActivity] = useState<{ key: string; products: ProductActivity[] } | null>(null)
  const [from, setFrom] = useState(() => today().slice(0, 8) + '01')
  const [to, setTo] = useState(today)
  const [entries, setEntries] = useState<Entry[]>([])
  const [entry, setEntry] = useState(() => emptyEntry(today()))
  const [editReference, setEditReference] = useState<string | null>(null)
  const [capital, setCapital] = useState({ cash: '', nonCash: '', allotted: '', shareCapital: '', valuation: '', valuationDate: '', valuationBasis: '', dividends: 'Unrecorded' })
  const [audience, setAudience] = useState<Audience>('shareholders')
  const [expenseFilter, setExpenseFilter] = useState<ExpenseChannel | 'all'>('all')
  const [highlights, setHighlights] = useState('')
  const [draft, setDraft] = useState('')
  const [message, setMessage] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [live, setLive] = useState<{ key: string; amount: number; count: number; refs: string[] } | null>(null)
  const [loadError, setLoadError] = useState('')
  const periodKey = from + '/' + to + '/' + refresh
  useEffect(() => {
    let current = true
    setLoadError('')
    setProductError('')
    setDraft('')
    if (from && to && from <= to) {
      supabase.rpc('brands_investor_product_activity', { p_from: from, p_to: to }).then(({ data, error }) => {
        if (!current) return
        if (error) setProductError('Could not load investor products. Please refresh.')
        else setActivity({ key: periodKey, products: data as ProductActivity[] })
      })
      supabase.rpc('brands_recharge_report', { p_from: from, p_to: to }).then(({ data, error }) => {
        if (!current) return
        if (error) setLoadError(error.message)
        else setLive({ key: periodKey, amount: Number(data.amount), count: Number(data.count), refs: data.refs })
      })
    }
    return () => { current = false }
  }, [from, to, periodKey])
  const livePeriod = live?.key === periodKey ? live : null

  const products = activity?.key === periodKey ? activity.products : null
  const selectedProducts = products?.filter(product => product.included) || []
  const productSales = selectedProducts.filter(product => Number(product.units) !== 0)
  const search = productSearch.trim().toLowerCase()
  const visibleProducts = search ? (products || []).filter(product =>
    (product.product_name + ' ' + product.sku).toLowerCase().includes(search)) : selectedProducts

  async function changeProduct(product: ProductActivity) {
    if (savingProduct) return
    setSavingProduct(true)
    setDraft('')
    setProductError('')
    try {
      const { error } = await supabase.rpc('set_brands_report_product', {
        p_product_id: product.product_id, p_included: !product.included,
      })
      if (error) throw error
      setRefresh(value => value + 1)
    } catch {
      setProductError('Could not save the product selection. Refresh to check its current status.')
    } finally { setSavingProduct(false) }
  }

  const postedRefs = new Set(livePeriod?.refs.map(ref => ref.trim().toUpperCase()))
  const periodEntries = entries.filter(item => item.date >= from && item.date <= to && !postedRefs.has(item.reference.trim().toUpperCase()))
  const pending = periodEntries.filter(item => item.attribution === 'review')
  const sum = (category: Category) => periodEntries.filter(item => item.category === category)
    .reduce((total, item) => total + brandsAmount(item), 0)
  const revenue = sum('external-sale') + sum('intercompany-sale')
  const directCosts = sum('cost-of-sales')
  const operatingExpenses = sum('operating-expense') + (livePeriod?.amount ?? 0)
  const grossProfit = revenue - directCosts
  const operatingResult = grossProfit - operatingExpenses
  const periodExpenses = periodEntries.filter(item => isExpense(item.category))
  const filteredExpenses = periodExpenses.filter(item => expenseFilter === 'all' || item.channel === expenseFilter)
  const displayedEntries = expenseFilter === 'all' ? entries : filteredExpenses
  const filteredBrandsExpenses = filteredExpenses.reduce((total, item) => total + brandsAmount(item), 0)
  const isRecharge = isBrandsRecharge(entry)
  const validPeriod = Boolean(from && to && from <= to)

  function saveEntry(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const reference = entry.reference.trim()
    const amount = money(entry.amount)
    const allocated = money(entry.brandsAmount)
    const note = entry.note.trim()
    if (!reference || !entry.date || !validAmount(amount) || amount === 0) {
      setMessage('Enter a reference, date and a nonzero TZS amount.')
      return
    }
    if (postedRefs.has(reference.toUpperCase()) || isRecharge) {
      setMessage('Record Maternity-paid Brands expenses in Cash Payment. Posted recharges are already included.')
      return
    }
    if (entries.some(item => item.reference === reference && item.reference !== editReference)) {
      setMessage('Use a unique source reference for each line, including credit notes.')
      return
    }
    if (entry.category === 'intercompany-sale' && !['brands', 'review'].includes(entry.attribution)) {
      setMessage('A sale from Brands to Maternity belongs to Brands. Use the external sale category for the resale.')
      return
    }
    if (entry.attribution === 'shared' && (!isExpense(entry.category) || !validAmount(allocated)
      || allocated === 0 || Math.sign(allocated) !== Math.sign(amount) || Math.abs(allocated) > Math.abs(amount) || !note)) {
      setMessage('For a shared expense, enter the Brands portion and the allocation basis.')
      return
    }

    const savedEntry = isExpense(entry.category) ? { ...entry, reference, note, rechargeSettled: isRecharge && entry.rechargeSettled }
      : { ...entry, reference, note, channel: 'unclassified' as const, payer: 'unrecorded' as const }
    setEntries(current => editReference
      ? current.map(item => item.reference === editReference ? savedEntry : item)
      : [...current, savedEntry])
    setEntry(emptyEntry(entry.date))
    setEditReference(null)
    setDraft('')
    setMessage('')
  }

  function generateDraft() {
    if (!products || savingProduct || !livePeriod || !validPeriod || (!periodEntries.length && !livePeriod.count && !productSales.length) || pending.length) {
      setMessage('Select a valid reporting period with transactions and resolve every record awaiting review.')
      return
    }
    const capitalFields = [capital.cash, capital.nonCash, capital.allotted, capital.shareCapital, capital.valuation].map(money)
    if (capitalFields.some(value => value !== null && (!validAmount(value) || value < 0))
      || (money(capital.valuation) !== null && (!capital.valuationDate || !capital.valuationBasis.trim()))) {
      setMessage('Enter valid capital figures and include the date and basis for any valuation.')
      return
    }

    const showAmount = (value: string) => value.trim() ? tzs(Number(value)) : 'Unrecorded'
    const prospectLines = [
      'Malkia Brands Ltd | Business update for invited prospects',
      'Private update for discussion',
      '',
      `Reporting period: ${from} to ${to}`,
      `Sales revenue: ${tzs(revenue)}`,
    ]
    const shareholderLines = [
      'Malkia Brands Ltd | Shareholder update',
      `Reporting period: ${from} to ${to}`,
      '',
      `Sales revenue: ${tzs(revenue)}`,
      `Cost of goods sold: ${tzs(directCosts)}`,
      `Gross profit: ${tzs(grossProfit)}`,
      `Operating expenses: ${tzs(operatingExpenses)}`,
      `Operating result from allocated entries: ${tzs(operatingResult)}`,
      `Inventory or supplier deposits: ${tzs(sum('inventory'))}`,
      `Fixed asset purchases: ${tzs(sum('asset'))}`,
      '',
      `Net investor cash contributions: ${showAmount(capital.cash)}`,
      `Non-cash contributions: ${showAmount(capital.nonCash)}`,
      `Nominal share capital: ${showAmount(capital.shareCapital)}`,
      `Confirmed allotted shares: ${capital.allotted || 'Unrecorded'}`,
      `Valuation: ${showAmount(capital.valuation)}${capital.valuation ? ` (${capital.valuationDate}; ${capital.valuationBasis.trim()})` : ''}`,
      `Dividends: ${capital.dividends}`,
    ]
    const financialActivity = periodEntries.length > 0 || livePeriod.count > 0
    const lines = financialActivity ? (audience === 'shareholders' ? shareholderLines : prospectLines)
      : [audience === 'shareholders' ? shareholderLines[0] : prospectLines[0], `Reporting period: ${from} to ${to}`, 'Financial figures awaiting entry.']
    if (productSales.length) lines.push('', 'Wholesale resales of selected products (before returns)',
      ...productSales.map(product => `${product.product_name} — ${Number(product.units).toLocaleString()} units · ${tzs(Number(product.resale_value))}`))
    if (highlights.trim()) lines.push('', 'Trading highlights', highlights.trim())
    setDraft(['DRAFT FOR REVIEW', ...lines].join('\n'))
    setMessage('')
  }

  function downloadDraft() {
    const url = URL.createObjectURL(new Blob([draft], { type: 'text/plain;charset=utf-8' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `malkia-brands-${audience}-draft-${to}.txt`
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const fieldGrid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 174px),1fr))', gap: 12 }
  const sectionStyle = { marginTop: 16 }
  const fieldStyle = { display: 'grid', gap: 5, alignContent: 'start' as const }

  return (
    <div className="page" onChange={() => { if (draft) setDraft('') }}>
      <div className="page-header"><div>
        <div className="page-title">Malkia Brands investor updates</div>
        <div className="page-sub">Posted supplier recharges load automatically. Add other reviewed figures for this draft session.</div>
      </div></div>

      <section className="card" aria-label="Reporting period">
        <div style={fieldGrid}>
          <label style={fieldStyle}>From<input className="form-input" type="date" value={from} onChange={event => setFrom(event.target.value)} /></label>
          <label style={fieldStyle}>Through<input className="form-input" type="date" value={to} onChange={event => setTo(event.target.value)} /></label>
        </div>
        <p role="status">{loadError || (livePeriod
          ? `${livePeriod.count} posted supplier recharges · ${tzs(livePeriod.amount)} included in operating expenses`
          : 'Loading posted supplier recharges…')}</p>
        <button type="button" className="btn btn-sm" onClick={() => setRefresh(value => value + 1)}>Refresh report</button>
        <dl style={fieldGrid}>
          <div><dt>Brands revenue</dt><dd>{tzs(revenue)}</dd></div>
          <div><dt>Gross profit</dt><dd>{tzs(grossProfit)}</dd></div>
          <div><dt>Operating expenses</dt><dd>{tzs(operatingExpenses)}</dd></div>
          <div><dt>Operating result</dt><dd>{tzs(operatingResult)}</dd></div>
          <div><dt>Records awaiting review</dt><dd>{pending.length}</dd></div>
        </dl>
      </section>

      <section className="card" style={sectionStyle}>
        <h2>Investor products</h2>
        <p>Choose the products tracked in investor updates and wholesale sales reports. Units sold count from the first qualifying purchase or goods receipt from Malkia Brands.</p>
        <label style={fieldStyle}>Find a product<input type="search" className="form-input" value={productSearch}
          placeholder="Search the catalogue by name or SKU" onChange={e => setProductSearch(e.target.value)} /></label>
        {productError && <p role="alert">{productError}</p>}
        {!products ? <p role="status">{productError ? 'Product figures unavailable.' : 'Loading investor products…'}</p> :
          <div style={{ overflowX: 'auto' }}><table className="tbl">
            <caption>Wholesale resales before returns. Brands revenue is recorded separately.</caption>
            <thead><tr><th>Include</th><th>Product</th><th>First qualifying receipt</th><th>Units sold</th><th>Wholesale resale value</th></tr></thead>
            <tbody>{visibleProducts.map(product => <tr key={product.product_id}>
              <td><input type="checkbox" aria-label={`Include ${product.product_name}`} checked={product.included}
                disabled={!can('inventory.edit') || savingProduct} onChange={() => changeProduct(product)} /></td>
              <td>{product.product_name} · {product.sku}</td>
              <td>{product.included ? product.receipt_date || 'Awaiting Brands stock' : '—'}</td>
              <td>{product.included && product.receipt_date ? Number(product.units).toLocaleString() : '—'}</td>
              <td>{product.included && product.receipt_date ? tzs(Number(product.resale_value)) : '—'}</td>
            </tr>)}</tbody>
          </table>{!visibleProducts.length && <p>{search ? 'No matching products.' : 'Search the catalogue to include a product.'}</p>}</div>}
      </section>

      <section className="card" style={sectionStyle}>
        <h2>Transaction allocation</h2>
        <form onSubmit={saveEntry}>
          <div style={fieldGrid}>
            <label style={fieldStyle}>Source reference<input className="form-input" value={entry.reference} onChange={e => setEntry({ ...entry, reference: e.target.value })} required /></label>
            <label style={fieldStyle}>Date<input className="form-input" type="date" value={entry.date} onChange={e => setEntry({ ...entry, date: e.target.value })} required /></label>
            <label style={fieldStyle}>Category<select className="form-input" value={entry.category} onChange={e => setEntry({ ...entry, category: e.target.value as Category })}>{categories.map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
            <label style={fieldStyle}>Attribution<select className="form-input" value={entry.attribution} onChange={e => setEntry({ ...entry, attribution: e.target.value as Attribution })}>
              <option value="review">Awaiting review</option><option value="brands">Malkia Brands</option><option value="maternity">Malkia Maternity</option><option value="shared">Shared expense</option>
            </select></label>
            <label style={fieldStyle}>Amount (TZS)<input className="form-input" type="number" step="1" value={entry.amount} onChange={e => setEntry({ ...entry, amount: e.target.value })} required /></label>
            {entry.attribution === 'shared' && <label style={fieldStyle}>Brands portion (TZS)<input className="form-input" type="number" step="1" value={entry.brandsAmount} onChange={e => setEntry({ ...entry, brandsAmount: e.target.value })} required /></label>}
            {isExpense(entry.category) && <>
              <label style={fieldStyle}>Expense channel<select className="form-input" aria-label="Expense channel" value={entry.channel} onChange={e => setEntry({ ...entry, channel: e.target.value as ExpenseChannel })}>
                {Object.entries(expenseChannels).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
              </select></label>
              <label style={fieldStyle}>Paid by<select className="form-input" aria-label="Paid by" value={entry.payer} onChange={e => setEntry({ ...entry, payer: e.target.value as ExpensePayer })}>
                {Object.entries(expensePayers).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
              </select></label>
            </>}
            <label style={fieldStyle}>{entry.attribution === 'shared'
              ? isRecharge ? 'Allocation basis and recharge reference' : 'Allocation basis'
              : isRecharge ? 'Recharge reference or narration' : 'Note'}<input className="form-input" value={entry.note} onChange={e => setEntry({ ...entry, note: e.target.value })} /></label>
          </div>
          <button className="btn btn-primary" style={sectionStyle}>{editReference ? 'Save transaction' : 'Add transaction'}</button>
          {editReference && <button type="button" className="btn" onClick={() => { setEntry(emptyEntry(today())); setEditReference(null) }}>Cancel edit</button>}
        </form>
        {entries.length > 0 && <div style={sectionStyle}>
          <label style={fieldStyle}>Review expenses by channel<select className="form-input" aria-label="Review expenses by channel" value={expenseFilter} onChange={e => setExpenseFilter(e.target.value as ExpenseChannel | 'all')}>
            <option value="all">All transactions</option>
            {Object.entries(expenseChannels).map(([value, text]) => <option key={value} value={value}>{text} expenses</option>)}
          </select></label>
          <p>Manually entered Brands share of {expenseFilter === 'all' ? 'all' : expenseChannels[expenseFilter].toLowerCase()} period expenses: {tzs(filteredBrandsExpenses)}</p>
          <div style={{ overflowX: 'auto' }}><table className="tbl">
          <caption>{expenseFilter === 'all' ? 'Entered transactions' : 'Expenses in the selected period and channel'}</caption>
          <thead><tr><th scope="col">Reference</th><th scope="col">Date</th><th scope="col">Category</th><th scope="col">Attribution</th><th scope="col">Channel</th><th scope="col">Paid by</th><th scope="col">Source amount</th><th scope="col">Brands portion</th><th scope="col">Actions</th></tr></thead>
          <tbody>{displayedEntries.map(item => <tr key={item.reference}>
            <td>{item.reference}</td><td>{item.date}</td><td>{label(item.category)}</td>
            <td>{{ review: 'Awaiting review', brands: 'Malkia Brands', maternity: 'Malkia Maternity', shared: 'Shared expense' }[item.attribution]}</td>
            <td>{isExpense(item.category) ? expenseChannels[item.channel] : '—'}</td>
            <td>{isExpense(item.category) ? expensePayers[item.payer] : '—'}</td>
            <td>{tzs(Number(item.amount))}</td><td>{item.attribution === 'review' ? 'Pending' : tzs(brandsAmount(item))}</td>
            <td><button type="button" className="btn btn-sm" aria-label={`Edit ${item.reference}`} onClick={() => { setEntry(item); setEditReference(item.reference); setMessage('') }}>Edit</button></td>
          </tr>)}</tbody>
        </table></div></div>}
      </section>

      <section className="card" style={sectionStyle}>
        <h2>Share capital, valuation and dividends</h2>
        <div style={fieldGrid}>
          {([
            ['cash', 'Net investor cash (TZS)'], ['nonCash', 'Non-cash contributions (TZS)'],
            ['allotted', 'Confirmed allotted shares'], ['shareCapital', 'Nominal share capital (TZS)'],
            ['valuation', 'Valuation (TZS)'],
          ] as const).map(([key, name]) => <label style={fieldStyle} key={key}>{name}<input className="form-input" type="number" min="0" step="1" value={capital[key]} onChange={e => setCapital({ ...capital, [key]: e.target.value })} /></label>)}
          <label style={fieldStyle}>Valuation date<input className="form-input" type="date" value={capital.valuationDate} onChange={e => setCapital({ ...capital, valuationDate: e.target.value })} /></label>
          <label style={fieldStyle}>Valuation basis<input className="form-input" value={capital.valuationBasis} onChange={e => setCapital({ ...capital, valuationBasis: e.target.value })} /></label>
          <label style={fieldStyle}>Dividend status<select className="form-input" value={capital.dividends} onChange={e => setCapital({ ...capital, dividends: e.target.value })}>{dividendStatuses.map(status => <option key={status}>{status}</option>)}</select></label>
        </div>
      </section>

      <section className="card" style={sectionStyle}>
        <h2>Generate investor update</h2>
        <label style={fieldStyle}>Audience<select className="form-input" value={audience} onChange={e => { setAudience(e.target.value as Audience); setHighlights('') }}>
          <option value="shareholders">Existing shareholders</option><option value="prospects">Invited prospects</option>
        </select></label>
        <label style={{ ...fieldStyle, ...sectionStyle }}>{audience === 'prospects' ? 'Highlights cleared for prospects' : 'Shareholder highlights'}
          <textarea className="form-input" rows={3} value={highlights} onChange={e => setHighlights(e.target.value)} />
        </label>
        <button type="button" className="btn btn-primary" style={sectionStyle} disabled={!livePeriod || !products || savingProduct || !!productError} onClick={generateDraft}>Generate draft</button>
        {message && <p role="alert">{message}</p>}
        {draft && <div style={sectionStyle}>
          <label style={fieldStyle}>Draft preview<textarea className="form-input" rows={12} value={draft} readOnly /></label>
          <button type="button" className="btn" style={sectionStyle} onClick={downloadDraft}>Download draft</button>
        </div>}
      </section>
    </div>
  )
}
