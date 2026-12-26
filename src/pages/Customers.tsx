import MobileDisclosure from '../components/MobileDisclosure'
import { BUSINESS_TYPES, REGIONS, DAR_AREAS, DAR, businessTypeLabel } from '../lib/customerClassification'
import BusinessTypeSummary from './customers/BusinessTypeSummary'
import WholesaleClassify from './customers/WholesaleClassify'
import CustomerMatching from '../components/CustomerMatching'
import { useState, useEffect, useLayoutEffect, useMemo, useCallback, useRef, useDeferredValue, useId } from 'react'
import { useSalespeople } from '../lib/useSalespeople'
import { supabase } from '../lib/supabase'
import { useInvoicePreview } from '../lib/useInvoicePreview'
import InvoicePreviewModal from '../components/InvoicePreviewModal'
import Toast from '../components/Toast'
import { FG } from '../components/FormHelpers'
import { tzs } from '../lib/utils'
import type { Page, LifeStage } from '../lib/types'
import { LIFE_STAGE_LABELS } from '../lib/types'
import { useTableSort } from '../lib/useTableSort'
import { useAuth } from '../lib/useAuth'
import { useIsMobile } from '../lib/useIsMobile'
import './Customers.css'
import { waNumber, buildReminderMessage } from '../lib/reminderTemplates'
import ContactWhatsAppDialog from './customers/ContactWhatsAppDialog'
import CashCustomerDetail from './customers/CashCustomerDetail'  // cash-customer profile: purchase history, top products, stage migration, notes

interface Customer {
  id: string; customer_number: string; name: string; company: string; contact_person: string
  // 'wholesale' replaces 'debtor' as the canonical label. We still accept
  // 'debtor' in the union for any rows that weren't migrated (e.g. by
  // forgetting to run migration 009) so they remain readable rather than
  // silently dropped from queries.
  customer_type: 'cash' | 'debtor' | 'wholesale'; segment: string
  // Wholesale classification (23 Dec 2026), see src/lib/customerClassification.ts.
  // Replaces Corporate / Wholesaler on screen; `segment` is still stored.
  business_type?: string | null; region?: string | null; area?: string | null
  whatsapp: string; email: string; phone: string
  address: string                  // physical / postal address
  tin_number: string | null        // Tanzanian TIN, raw entry, format NNN-NNN-NNN
  credit_limit: number; credit_days?: number | null; payment_terms: string
  credit_hold?: boolean; credit_hold_reason?: string | null; credit_hold_at?: string | null
  balance: number; crown_points: number; is_active: boolean
  is_hidden?: boolean              // soft hide flag — excluded from pickers, kept in reports
  last_purchase_date: string; last_purchase_amount: number; notes: string
  created_at: string
  // Journey fields (populated for cash customers via customer_metrics view join)
  life_stage?: LifeStage | null
  lifecycle_stage?: string | null
  owner_user_id?: string | null
  owner_name?: string | null
  stage_paused?: boolean
}

interface LedgerEntry {
  id: string; posting_date: string; document_type: string
  document_ref: string; description: string
  amount: number; remaining_amount: number; is_open: boolean; due_date: string
}

// Keyed by the customer_type literal. The dictionary still maps the legacy
// 'debtor' key to the same list so transitional rows render correctly.
// How long a wholesaler has to pay, in days. 0 means cash on delivery.
// credit_days is the stored figure (kept in step with the payment terms by the
// database); the terms text (NET45, NET7, COD) is the fallback for older rows.
const creditDays = (c: { credit_days?: number | null; payment_terms?: string | null }): number => {
  if (typeof c.credit_days === 'number' && c.credit_days >= 0) return c.credit_days
  return parseInt(String(c.payment_terms || '').replace(/\D/g, ''), 10) || 0
}
// One colour per kind of document, used for both the reference number and its label on
// the customer statement, so an invoice, a receipt and a credit note can be told apart at a
// glance (Joe, 24 Nov 2026). Mid tones chosen to read on both the light and the dark theme.
// A new kind of document only needs a line here; anything unknown falls back to grey.
const DOC_COLOR: Record<string, { color: string; label: string }> = {
  invoice:         { color: '#D97706', label: 'invoice' },        // amber: money owed to us
  receipt:         { color: '#16A34A', label: 'receipt' },        // green: money received
  payment:         { color: '#16A34A', label: 'payment' },
  credit_note:     { color: '#7C3AED', label: 'credit note' },    // purple: we reduced what they owe
  debit_note:      { color: '#DB2777', label: 'debit note' },     // pink: we increased what they owe
  journal:         { color: '#2563EB', label: 'journal' },        // blue: accountant's adjustment
  journal_entry:   { color: '#2563EB', label: 'journal' },
  cash_sale:       { color: '#0891B2', label: 'cash sale' },      // cyan
  opening_balance: { color: '#64748B', label: 'opening balance' },
}
const docStyle = (type: string | null | undefined) =>
  DOC_COLOR[String(type || '')] || { color: '#64748B', label: String(type || 'entry').replace(/_/g, ' ') }

const creditPeriodLabel = (c: { credit_days?: number | null; payment_terms?: string | null }): string => {
  const d = creditDays(c)
  return d > 0 ? `${d} day${d === 1 ? '' : 's'}` : 'COD'
}

const SEGMENTS: Record<'cash' | 'wholesale' | 'debtor', string[]> = {
  cash:      ['Retail', 'Wholesale'],
  wholesale: ['Corporate', 'Wholesale'],
  debtor:    ['Corporate', 'Wholesale'],
}
const PAYMENT_TERMS = ['COD', 'NET7', 'NET14', 'NET30', 'NET60', 'NET90']

// ─── What the list actually needs ───────────────────────────────────────────
// `customers` has 68 columns. This page reads 23 of them: the table cells, the
// edit form, and the flags the filters key on. select('*') was shipping the
// other 45 as well — measured on live data, 2.27 MB of JSON for 1409 cash
// contacts against 0.78 MB for this list. Two thirds of every load was
// columns nothing on screen ever looked at.
//
// KEEP THIS IN SYNC with the edit form. Every field openEdit() reads and
// save() writes is here on purpose; drop one and the form silently opens
// blank and then saves the blank over a good value. If you add a field to
// the form, add the column here in the same commit.
const LIST_COLUMNS = [
  'id', 'customer_number', 'name', 'company', 'contact_person',
  'customer_type', 'segment', 'whatsapp', 'email', 'phone', 'address',
  'tin_number', 'credit_limit', 'payment_terms', 'assigned_salesperson_id',
  'balance', 'crown_points', 'is_active', 'is_hidden',
  'last_purchase_date', 'notes', 'stage_paused', 'life_stage',
  'business_type', 'region', 'area',
  // Needed for the Pending approval badge, filter and the Approve / Reject
  // banner. Left out at first (22 Dec), so none of those could ever show.
  'approval_status', 'approval_requested_at',
].join(', ')

// ─── List cache ─────────────────────────────────────────────────────────────
// Module-level so it outlives the component: switching to the ledger and back,
// or flipping between the cash and wholesale tabs, is a state change here
// rather than another 0.78 MB down the wire.
//
// Deliberately NOT persisted to localStorage. Customer balances are money on
// screen, and a stale balance read off disk minutes or days later is worse
// than a spinner. In memory only, 2 minute ceiling, dies on reload.
//
// Any write to a customer must call invalidateCustomerCache(). The reads are
// the easy half; invalidation is where this kind of cache goes wrong.
const LIST_TTL_MS = 120_000
type ListTab = 'cash' | 'wholesale'
const listCache = new Map<ListTab, { rows: Customer[]; at: number }>()

function readListCache(tab: ListTab): Customer[] | null {
  const hit = listCache.get(tab)
  if (!hit) return null
  if (Date.now() - hit.at > LIST_TTL_MS) { listCache.delete(tab); return null }
  return hit.rows
}
function writeListCache(tab: ListTab, rows: Customer[]) {
  listCache.set(tab, { rows, at: Date.now() })
}
export function invalidateCustomerCache() {
  listCache.clear()
}

const Ic = ({ n, s = 14, c = 'currentColor' }: { n: string; s?: number; c?: string }) => {
  const p = { width: s, height: s, fill: 'none', stroke: c, strokeWidth: 1.8, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, viewBox: '0 0 24 24' }
  if (n === 'user')    return <svg {...p}><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
  if (n === 'plus')    return <svg {...p}><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
  // A full arrow, the same shape as the Back button in the top bar. The bare "<" chevron it
  // replaced read as a breadcrumb or a collapse control, not as "go back".
  if (n === 'back')    return <svg {...p} strokeWidth={2}><path d="M19 12H5M12 19l-7-7 7-7"/></svg>
  if (n === 'ledger')  return <svg {...p}><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>
  if (n === 'edit')    return <svg {...p}><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
  if (n === 'wa')      return <svg {...p}><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>
  if (n === 'refresh') return <svg {...p}><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
  if (n === 'csv')     return <svg {...p}><rect x="2" y="3" width="20" height="18" rx="2"/><path d="M8 3v18M2 9h20M2 15h20"/></svg>
  return <svg {...p}><circle cx="12" cy="12" r="10"/></svg>
}

const EMPTY_FORM = {
  name: '', company: '', contact_person: '',
  // Includes 'debtor' in the union to accept legacy rows opened for edit.
  // On save we coerce non-cash values to 'wholesale' so editing migrates
  // the row.
  customer_type: 'cash' as 'cash' | 'wholesale' | 'debtor',
  segment: 'Retail',
  business_type: '', region: '', area: '',
  whatsapp: '', email: '', phone: '', address: '',
  tin_number: '',
  credit_limit: '0', payment_terms: 'COD', notes: '', assigned_salesperson_id: ''
}

/* Search rules for the customer list.
   The old rule also looked for the typed text anywhere inside the customer
   number. Every wholesale number begins "WHL-10-", so typing h, w, l, 1 or 0
   matched nearly every customer and the list never narrowed.
     - one letter: customers with a word that STARTS with it (name, company
       or contact person), so "h" finds H & E Pharmacy and Happy Baby Shop
     - two or more characters: found anywhere in those three fields
     - customer number: only when the text reads like a number search, either
       starting with the code (WHL, DEB, CONT) or digits matched against the
       serial at the end, not against the shared "10" branch part
     - WhatsApp number: needs at least three digits */
const SEARCH_SKIP_WORDS = new Set(['ltd', 'limited', 'co', 'company', 'and', 'the'])
const searchWords = (c: { name?: string | null; company?: string | null; contact_person?: string | null }) =>
  [c.name, c.company, c.contact_person].filter(Boolean).join(' ').toLowerCase()
function matchesCustomerSearch(c: { name?: string | null; company?: string | null; contact_person?: string | null; whatsapp?: string | null; customer_number?: string | null }, q: string): boolean {
  const hay = searchWords(c)
  if (q.length === 1 && /[a-z]/.test(q)) {
    // company suffixes are not what anyone is looking for when typing one letter
    if (hay.split(/[^a-z0-9]+/).some(w => w.startsWith(q) && !SEARCH_SKIP_WORDS.has(w))) return true
  } else {
    if (hay.includes(q)) return true
    // names written with symbols: "he" or "h&e" should still find "H & E Pharmacy"
    const squash = (t: string) => t.toLowerCase().replace(/[^a-z0-9]/g, '')
    const qs = squash(q)
    if (qs.length >= 2 && (squash(c.company || '').startsWith(qs) || squash(c.name || '').startsWith(qs))) return true
  }

  const number = (c.customer_number || '').toLowerCase()
  const typed = q.replace(/[\s-]/g, '')                 // what was typed, ignoring spaces and dashes
  const digits = q.replace(/\D/g, '')                   // only its digits
  if (/^[a-z]{3,}/.test(typed) && number.replace(/-/g, '').startsWith(typed)) return true   // "whl", "whl-10-0089", "deb"
  if (digits && digits === typed.replace(/^\+/, '')) {  // the user typed a number, nothing else
    const serial = number.split('-').pop() || ''
    if (serial.includes(digits) || number.replace(/\D/g, '').endsWith(digits)) return true
    if (digits.length >= 3 && (c.whatsapp || '').replace(/\D/g, '').includes(digits.replace(/^0/, ''))) return true   // 0750... also finds +255750...
  }
  return false
}
/** While searching, customers whose name begins with the typed text come first. */
function rankBySearch<T extends { name?: string | null; company?: string | null }>(rows: T[], q: string): T[] {
  if (!q) return rows
  const starts = (r: T) => (r.company || r.name || '').toLowerCase().startsWith(q) || (r.name || '').toLowerCase().startsWith(q)
  return [...rows.filter(starts), ...rows.filter(r => !starts(r))]
}

// Where the reader was in the customer list when they opened a customer or a
// form: which tab, how far down, and how many rows were painted. Module-level
// so it outlives this page being rebuilt on the way back from another page.
let listPlace: { tab: 'cash' | 'wholesale'; tops: number[]; rows: number } | null = null

export default function Customers({ onNav, onViewStatement, onReceipt, initialTab, onTabChange, openLedgerId, onLedgerChange, onCloseLedger }: {
  /** Set when one customer's card is shown on top of another screen (the sales
   *  invoice). Back then closes the card instead of showing the customer list. */
  onCloseLedger?: () => void; onNav?: (p: Page) => void; onViewStatement?: (customerId: string) => void; onReceipt?: (customerId: string) => void; initialTab?: 'cash'|'wholesale'; onTabChange?: (t: 'cash'|'wholesale') => void; openLedgerId?: string | null; onLedgerChange?: (id: string | null) => void }) {
  // Tabs: 'cash' = retail walk-ins; 'wholesale' = sales-invoice customers
  // (formerly labelled "Debtors"; see migration 009).
  // The tab is seeded from (and reported back to) the parent, so navigating away
  // to a ledger or receipt and pressing Back returns you to the SAME tab rather
  // than snapping to 'cash'.
  const isMobile = useIsMobile()
  const [selectingOnMobile, setSelectingOnMobile] = useState(false)
  const [mobileOptionsOpen, setMobileOptionsOpen] = useState(false)
  const [expandedCustomerKey, setExpandedCustomerKey] = useState<string | null>(null)
  const customerOptionsId = useId()
  const customerOptionsButton = useRef<HTMLButtonElement>(null)
  const [tab, setTabState] = useState<'cash'|'wholesale'>(initialTab || 'cash')
  // Total Past Due (Joe, 28 Sep): EXACT figure from open-item accounting —
  // customer_ledger_entries keeps remaining_amount per invoice, so this is
  // the sum of open invoice remainders whose due_date has passed, no FIFO
  // guessing. byCust powers the click-to-filter on the header button.
  const [pastDue, setPastDue] = useState<{ total: number; byCust: Record<string, number> }>({ total: 0, byCust: {} })
  const [overdueOnly, setOverdueOnly] = useState(false)
  const setTab = (t: 'cash'|'wholesale') => {
    setExpandedCustomerKey(null)
    // The type filter means "segment" on retail and "business type" on
    // wholesale, so a value from one tab is meaningless on the other.
    setSegFilter('all'); setRegionFilter('all')
    setTabState(t); onTabChange?.(t)
    // Refresh-proof: App seeds its state from this key on boot.
    try { localStorage.setItem('malkia.customers.tab', t) } catch { /* private mode */ }
  }

  // Wholesale customer management is locked to permission holders (super admin
  // or the matching customers.create / edit / delete permission). Cash walk-in
  // contacts stay open to all staff. The database enforces this too (migration
  // 012) — this is the UI half.
  const { isSuperAdmin, can, user } = useAuth()
  // Wholesale customer approval (22 Dec 2026): a wholesale customer added by
  // anyone else waits as "pending" until the super admin approves it. This is
  // the named super admin on the user record, the same test the database uses.
  const isApprover = user?.is_super_admin === true
  const isSuper = isSuperAdmin()
  const canCreateCustomers = isSuper || can('customers.create')
  const canEditCustomers   = isSuper || can('customers.edit')
  const canDeleteCustomers = isSuper || can('customers.delete')
  // Cash customers are editable by everyone; non-cash needs the matching perm.
  // Passing no customer falls back to the active tab (used for the Add button).
  const canEditFor = (c?: { customer_type?: string } | null) =>
    ((c ? c.customer_type : (tab === 'cash' ? 'cash' : 'wholesale')) === 'cash') || canEditCustomers

  const [customers, setCustomers] = useState<Customer[]>([])
  const [search, setSearch] = useState('')
  // On the wholesale tab this holds a business type ('none' = not set yet);
  // on the retail tab it is still the old segment.
  const [segFilter, setSegFilter] = useState('all')
  const [regionFilter, setRegionFilter] = useState('all')
  const [stageFilter, setStageFilter] = useState<'all'|'unclassified'|LifeStage>('all')
  const [showPausedOnly, setShowPausedOnly] = useState(false)
  // When true, the wholesale list shows soft-hidden contacts too. Hidden
  // rows are kept fully usable for reports but excluded by default so the
  // active roster stays tidy.
  const [showHidden, setShowHidden] = useState(false)
  const [loading, setLoading] = useState(true)
  // Pending approval: how many are waiting (any tab), the "show only those"
  // filter, and which one is being approved or rejected right now.
  const [pendingTotal, setPendingTotal] = useState(0)
  const [pendingOnly, setPendingOnly] = useState(false)
  const [deciding, setDeciding] = useState<string | null>(null)
  const countPending = useCallback(async () => {
    const { count, error } = await supabase.from('customers')
      .select('id', { count: 'exact', head: true }).eq('approval_status', 'pending').eq('is_active', true)
    if (!error) setPendingTotal(count || 0)
  }, [])
  const [toast, setToast] = useState('')
  const [toastType, setToastType] = useState<'success'|'error'>('success')

  // Views: list | ledger | form
  const [view, setView] = useState<'list'|'ledger'|'form'|'restoring'|'classify'>(
    // A saved open-profile id means we are on our way back to that
    // profile after a refresh — don't flash the list first (Joe, 5 Oct).
    openLedgerId ? 'restoring' : 'list'
  )
  const [selected, setSelected] = useState<Customer | null>(null)
  const [waCustomer, setWaCustomer] = useState<Customer | null>(null)
  const [ledger, setLedger] = useState<LedgerEntry[]>([])
  // Invoice drill-down: click an invoice row in the ledger to view the document.
  const invoicePreview = useInvoicePreview()
  const [loadingLedger, setLoadingLedger] = useState(false)

  // Form
  const { salespeople, label: spLabel } = useSalespeople()
  const [form, setForm] = useState(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const setF = (k: string, v: string) => setForm(f => ({ ...f, [k]: v }))

  // Bulk selection of customers for "Send template to many" / "Log as sent"
  // workflows. Selection is cash-only (the bulk WhatsApp flow doesn't apply
  // to wholesale debtors).
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [bulkActionOpen, setBulkActionOpen] = useState<'send' | 'log' | null>(null)
  const [bulkTemplates, setBulkTemplates] = useState<Array<{ id: string; name: string; category: string; body: string; is_transactional: boolean }>>([])
  const [bulkSelectedTemplateId, setBulkSelectedTemplateId] = useState<string>('')
  const [bulkAdvanceStage, setBulkAdvanceStage] = useState<string>('')
  const [bulkSaving, setBulkSaving] = useState(false)

  // Reset selection when switching tab or filters that change the row set
  useEffect(() => { setSelectedIds(new Set()) }, [tab, search, segFilter, stageFilter, showPausedOnly])

  // Lazy-load templates the first time a bulk action modal opens
  useEffect(() => {
    if (bulkActionOpen && bulkTemplates.length === 0) {
      supabase
        .from('whatsapp_templates')
        .select('id, name, category, body, is_transactional')
        .eq('is_active', true)
        .order('category')
        .order('name')
        .then(({ data }) => setBulkTemplates((data ?? []) as any))
    }
  }, [bulkActionOpen])

  const toggleSelected = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  const toggleAllVisible = (visibleIds: string[]) => {
    setSelectedIds(prev => {
      const allSelected = visibleIds.every(id => prev.has(id))
      if (allSelected) {
        const next = new Set(prev)
        visibleIds.forEach(id => next.delete(id))
        return next
      }
      const next = new Set(prev)
      visibleIds.forEach(id => next.add(id))
      return next
    })
  }

  // Remind shortcut (Joe, 27 Sep): same template, same phone rules, same
  // ar_reminders log as the Payment Reminders workqueue — via the shared
  // lib, so the two can never drift. Targets the most overdue open
  // invoice, else the next one falling due.
  const sendReminderShortcut = async () => {
    if (!selected) return
    const phone = waNumber(selected.whatsapp || selected.phone)
    if (!phone) { setToast('No WhatsApp or phone number on file for this customer.'); setToastType('error'); return }
    const today = new Date().toISOString().slice(0, 10)
    const openInv = ledger.filter(e =>
      e.is_open && e.due_date && (e.document_type || '').toLowerCase().includes('invoice'))
    if (openInv.length === 0) { setToast('No open invoices to remind about.'); setToastType('error'); return }
    const overdue = openInv.filter(e => e.due_date < today).sort((a, b) => a.due_date.localeCompare(b.due_date))
    const upcoming = openInv.filter(e => e.due_date >= today).sort((a, b) => a.due_date.localeCompare(b.due_date))
    const target = overdue[0] || upcoming[0]
    const isOverdue = !!overdue[0]
    const msg = buildReminderMessage({
      customerName: selected.company || selected.name,
      contactPerson: selected.contact_person,
      invoiceRef: target.document_ref,
      amount: target.remaining_amount || target.amount,
      dueDateIso: target.due_date,
      balance: selected.balance || 0,
      overdue: isOverdue,
    })
    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener')
    const dtd = Math.round((new Date(target.due_date + 'T00:00:00').getTime() - new Date(today + 'T00:00:00').getTime()) / 86400000)
    const stage = isOverdue ? 'overdue' : (dtd <= 1 ? 'pre1' : dtd <= 2 ? 'pre2' : dtd <= 3 ? 'pre3' : dtd <= 4 ? 'pre4' : 'pre7')
    const { error } = await supabase.from('ar_reminders').insert({
      customer_id: selected.id, invoice_ref: target.document_ref,
      due_date: target.due_date, amount: target.remaining_amount || target.amount,
      stage, channel: 'whatsapp_web', sent_by: null,
    })
    if (error) { setToast(`Opened WhatsApp but the log failed: ${error.message}`); setToastType('error') }
    else { setToast(`Reminder for ${target.document_ref} opened in WhatsApp and logged.`); setToastType('success') }
  }

  const submitBulkLog = async () => {
    if (!bulkSelectedTemplateId || selectedIds.size === 0) return
    setBulkSaving(true)
    const { error } = await supabase.rpc('log_whatsapp_send_bulk', {
      p_template_id:      bulkSelectedTemplateId,
      p_customer_ids:     Array.from(selectedIds),
      p_merged_body:      null,  // backfill: use template body as-is
      p_advance_stage_to: bulkAdvanceStage || null,
    })
    setBulkSaving(false)
    if (error) {
      setToast('Bulk log failed: ' + error.message); setToastType('error')
      return
    }
    setToast(`Logged ${selectedIds.size} send${selectedIds.size === 1 ? '' : 's'}`); setToastType('success')
    setBulkActionOpen(null)
    setBulkSelectedTemplateId('')
    setBulkAdvanceStage('')
    setSelectedIds(new Set())
    invalidateCustomerCache(); load({ force: true })  // stage may have advanced
  }


  useEffect(() => { load() }, [tab])
  useEffect(() => { countPending() }, [countPending])
  useEffect(() => { if (pendingTotal === 0) setPendingOnly(false) }, [pendingTotal])

  // If we left this page to take a receipt (or view a statement) while a
  // customer's ledger was open, reopen that ledger when we come back, so Back
  // lands where the user was rather than on the bare list.
  const [restored, setRestored] = useState(false)
  useEffect(() => {
    if (restored || !openLedgerId || customers.length === 0) return
    const c = customers.find(x => x.id === openLedgerId)
    if (c) { setRestored(true); openLedger(c); return }
    // Not in the list that is loaded. The list holds one tab at a time (cash
    // or wholesale), so a wholesale customer opened while the cash tab is
    // showing was treated as missing and the whole list appeared instead of
    // their card. Look the customer up directly before giving up.
    setRestored(true)
    supabase.from('customers').select('*').eq('id', openLedgerId).maybeSingle().then(({ data }) => {
      if (data) { openLedger(data as Customer); return }
      // Truly gone (hidden or deleted): back to the list and forget the key,
      // otherwise 'restoring' would strand.
      setView('list'); onLedgerChange?.(null)
    })
  }, [openLedgerId, customers, restored])

  // Each load takes a ticket. Only the newest ticket may put rows on screen.
  // Without this a slow load for one tab could finish after the person had
  // already switched to the other tab and overwrite its list: Wholesale
  // selected, retail contacts showing (Joe, 26 Dec 2026; reproduced live by
  // clicking Retail then Wholesale while the 2,600 retail contacts loaded).
  const loadTicket = useRef(0)
  const load = async (opts: { force?: boolean } = {}) => {
    const ticket = ++loadTicket.current
    // Serve the last answer instantly when it is still warm. Tab switches and
    // coming back from a ledger or a statement were both full reloads before
    // this, which on mobile data meant staring at a spinner for a list the
    // browser had already downloaded a moment earlier.
    if (!opts.force) {
      const hit = readListCache(tab)
      if (hit) { setCustomers(hit); setLoading(false); return }
    }

    setLoading(true)
    // Rows on screen that belong to the other tab are dropped at once, so the
    // wrong list is never shown while this tab's own list is on its way.
    setCustomers(prev => prev.some(c => (c.customer_type === 'cash') !== (tab === 'cash')) ? [] : prev)

    // For the wholesale tab, accept BOTH 'wholesale' (canonical) AND
    // 'debtor' (legacy) so a partially-migrated DB still renders correctly.
    // We pull hidden rows in the query and filter them out in `filtered`
    // below so the "Show hidden" toggle is a client-side flip rather than
    // a round-trip.
    //
    // Supabase caps any select at 1000 rows by default, so this still pages.
    // What changed is the SHAPE of the paging. It used to be strictly
    // sequential: every customer page awaited, then the metrics fetched in
    // chunks of 200 ids, each chunk awaited. At 1409 cash contacts that is
    // 2 + 8 = 10 round trips one after another. Over Tanzanian mobile data
    // at ~200ms each, that is roughly two seconds of pure waiting before a
    // single byte of the second page is asked for.
    //
    // Now: page 0 of customers and page 0 of metrics go out together, then
    // page 1 of both together, and so on. Two waves instead of ten trips.
    const PAGE = 1000

    const customerPage = (from: number) => (
      tab === 'cash'
        ? supabase.from('customers').select(LIST_COLUMNS)
            .eq('customer_type', 'cash').eq('is_active', true).order('name').range(from, from + PAGE - 1)
        : supabase.from('customers').select(LIST_COLUMNS)
            .in('customer_type', ['wholesale', 'debtor']).eq('is_active', true).order('name').range(from, from + PAGE - 1)
    )

    // Metrics only matter on the cash tab. Paged by range rather than chunked
    // by id: the old `.in(200 ids)` shape was a workaround for the 1000-row
    // cap, but range() solves the same problem in a fifth of the requests and
    // without stuffing 200 UUIDs into a URL.
    const metricsPage = (from: number) => (
      supabase.from('customer_metrics')
        .select('customer_id, life_stage, lifecycle_stage')
        .order('customer_id').range(from, from + PAGE - 1)
    )

    const all: Customer[] = []
    const byId = new Map<string, { life_stage: LifeStage | null; lifecycle_stage: string | null }>()
    let moreCustomers = true
    let moreMetrics = tab === 'cash'

    for (let from = 0; moreCustomers || moreMetrics; from += PAGE) {
      const [cRes, mRes] = await Promise.all([
        moreCustomers ? customerPage(from) : Promise.resolve(null),
        moreMetrics ? metricsPage(from) : Promise.resolve(null),
      ])

      if (cRes) {
        const page = (cRes.data ?? null) as Customer[] | null
        if (cRes.error || !page) moreCustomers = false
        else {
          all.push(...page)
          if (page.length < PAGE) moreCustomers = false
        }
      }

      if (mRes) {
        const page = (mRes.data ?? null) as Array<{ customer_id: string; life_stage: LifeStage | null; lifecycle_stage: string | null }> | null
        if (mRes.error || !page) moreMetrics = false
        else {
          for (const m of page) byId.set(m.customer_id, { life_stage: m.life_stage, lifecycle_stage: m.lifecycle_stage })
          if (page.length < PAGE) moreMetrics = false
        }
      }

      // Guard against a query that keeps returning full pages forever.
      if (from > PAGE * 50) break
    }

    // A newer load has started since (the person switched tab or saved):
    // this answer is for a list no longer on screen. Keep it for that tab's
    // next visit, but leave the screen to the newer load.
    const superseded = ticket !== loadTicket.current
    if (all.length === 0 && customers.length === 0) { if (!superseded) setLoading(false); return }

    const rows: Customer[] = tab === 'cash'
      ? all.map(r => {
          const m = byId.get(r.id)
          return { ...r, life_stage: m?.life_stage ?? null, lifecycle_stage: m?.lifecycle_stage ?? null }
        })
      : all

    writeListCache(tab, rows)
    if (superseded) return
    setCustomers(rows)
    setLoading(false)
  }

  const showToast = (msg: string, type: 'success'|'error' = 'success') => { setToast(msg); setToastType(type) }
  // Wholesale customers still missing a business type or a region.
  const toClassify = useMemo(
    () => tab === 'wholesale' ? customers.filter(c => c.customer_type !== 'cash' && (!c.business_type || !c.region)).length : 0,
    [customers, tab])

  // ── Keep the reader's place in the list ──────────────────────────────────
  // The list, a customer's profile and the edit form all share one scrolling
  // area. Opening a customer from far down the list and coming back used to
  // land at the top, so the place had to be found again by scrolling (Joe,
  // 21 Dec 2026). Remember where the list was on the way out, start the
  // profile at its top, and put the list back exactly there on return.
  // The place lives outside the component (listPlace, top of this file) so it
  // also survives the detour profile → Statement or Receipt → Back, which
  // rebuilds this page. It records how many rows were painted too, because
  // the list paints in batches and a spot 300 rows down does not exist until
  // those rows are drawn.
  // Which element scrolls depends on the screen: on a computer it is the
  // page itself (.page), on a phone it is the area around it. Both are
  // remembered and both are put back, so neither layout is missed. (The
  // first version watched only the outer area and did nothing on desktop.)
  const pageScrollers = () => [
    document.querySelector<HTMLElement>('.app-content-scroll .page'),
    document.querySelector<HTMLElement>('.app-content-scroll'),
  ]
  const leaveList = () => {
    if (view !== 'list') return            // only the list's own position is worth keeping
    const els = pageScrollers()
    listPlace = { tab, tops: els.map(el => el?.scrollTop ?? 0), rows: windowSize }
    els.forEach(el => { if (el) el.scrollTop = 0 })
  }
  useLayoutEffect(() => {
    if (view !== 'list' || loading || !listPlace) return
    const place = listPlace
    listPlace = null
    if (place.tab !== tab) return
    pageScrollers().forEach((el, i) => { if (el) el.scrollTop = place.tops[i] })
  }, [view, loading])

  const [showMatching, setShowMatching] = useState(false)
  const openLedger = async (c: Customer) => {
    leaveList()
    setSelected(c); setView('ledger'); setLoadingLedger(true)
    onLedgerChange?.(c.id)   // remember it, so returning from a receipt reopens this ledger
    // Fetch the customer row FRESH alongside the ledger. The list row passed
    // in here is a snapshot from whenever the customers list last loaded, so
    // after posting receipts the header card (balance, credit used) showed a
    // stale figure next to a fresh ledger table until the list happened to
    // reload. Secondary sort on created_at keeps same-day entries (e.g. two
    // receipts posted minutes apart) in true posting order so the running
    // balance column reads correctly.
    const [{ data }, { data: freshCust }] = await Promise.all([
      supabase.from('customer_ledger_entries')
        .select('*').eq('customer_id', c.id)
        .order('posting_date', { ascending: false })
        .order('created_at', { ascending: false }),
      supabase.from('customers').select('*').eq('id', c.id).single(),
    ])
    if (data) setLedger(data as LedgerEntry[])
    if (freshCust) setSelected(freshCust as Customer)
    setLoadingLedger(false)
  }

  const openAdd = () => {
    setForm({ ...EMPTY_FORM, customer_type: tab === 'cash' ? 'cash' : 'wholesale', segment: tab === 'cash' ? 'Retail' : 'Corporate' })
    leaveList()
    setSelected(null); setView('form')
  }

  const openEdit = (c: Customer) => {
    leaveList()
    setSelected(c)
    // Always coerce legacy 'debtor' to 'wholesale' on the form so saving
    // an edited legacy row auto-migrates it. Avoids leaving 'debtor' in
    // the DB after the user has touched the record.
    const ct: 'cash' | 'wholesale' = c.customer_type === 'cash' ? 'cash' : 'wholesale'
    setForm({
      name: c.name, company: c.company || '', contact_person: c.contact_person || '',
      customer_type: ct,
      segment: c.segment, whatsapp: c.whatsapp || '', email: c.email || '',
      business_type: c.business_type || '', region: c.region || '', area: c.area || '',
      phone: (c as any).phone || '', address: (c as any).address || '',
      tin_number: (c as any).tin_number || '',
      credit_limit: String(c.credit_limit || 0),
      payment_terms: c.payment_terms || 'COD', notes: c.notes || '',
      assigned_salesperson_id: (c as any).assigned_salesperson_id || ''
    })
    setView('form')
  }

  const generateNumber = async (type: 'cash'|'wholesale'): Promise<string> => {
    if (type === 'cash') {
      const { count } = await supabase.from('customers').select('*', { count: 'exact', head: true }).eq('customer_type', 'cash')
      return `CONT-${String((count || 0) + 10001)}`
    } else {
      // Look at BOTH WHL- prefixed (new) and DEB- prefixed (legacy) numbers
      // so the next sequence never collides with a pre-migration row.
      const { data } = await supabase.from('customers')
        .select('customer_number')
        .in('customer_type', ['wholesale', 'debtor'])
        .order('customer_number', { ascending: false })
        .limit(50)
      let maxNum = 0
      for (const row of (data || []) as { customer_number: string }[]) {
        const m = row.customer_number?.match(/^(WHL|DEB)-10-(\d+)$/)
        if (m) {
          const n = parseInt(m[2], 10)
          if (!isNaN(n) && n > maxNum) maxNum = n
        }
      }
      return `WHL-10-${String(maxNum + 1).padStart(4, '0')}`
    }
  }

  const save = async () => {
    const isWholesale = form.customer_type !== 'cash'  // 'wholesale' or legacy 'debtor'
    const displayName = isWholesale ? form.company.trim() : form.name.trim()
    if (!displayName) { showToast(isWholesale ? 'Company name required' : 'Customer name required', 'error'); return }
    if (isWholesale && !(form as any).contact_person?.trim()) { showToast('Contact person required', 'error'); return }
    // New wholesale customers must be classified, or the follow-up reports
    // fill up with "not set". Existing ones are caught up on the Classify screen.
    if (isWholesale && !selected && !form.business_type) { showToast('Choose the business type (baby shop, pharmacy, ...)', 'error'); return }
    if (isWholesale && !selected && !form.region) { showToast('Choose the region this customer is in', 'error'); return }
    if (form.customer_type === 'cash' && !form.whatsapp.trim()) { showToast('WhatsApp number required for cash contacts', 'error'); return }
    setSaving(true)
    try {
      const customerNumber = selected?.customer_number || await generateNumber(form.customer_type as 'cash'|'wholesale')
      const payload: any = {
        // For wholesale: name = company name for searching; for cash: name = person name
        name: isWholesale ? form.company.trim() : form.name.trim(),
        company: form.company.trim() || null,
        contact_person: (form as any).contact_person?.trim() || null,
        customer_type: form.customer_type,
        // Credit policy: new wholesale customers start Tier A / 7 days
        // until the quarterly re-grade upgrades them on real volume.
        ...(form.customer_type === 'wholesale' && !selected ? { credit_tier: 'A', credit_days: 7 } : {}),
        segment: form.segment.toLowerCase(),
        ...(isWholesale ? {
          business_type: form.business_type || null,
          region: form.region || null,
          area: form.region === DAR ? (form.area || null) : null,
        } : {}),
        whatsapp: form.whatsapp.trim() || null,
        email: form.email.trim() || null,
        phone: (form as any).phone?.trim() || null,
        address: (form as any).address?.trim() || null,
        tin_number: (form as any).tin_number?.trim() || null,
        credit_limit: parseFloat(form.credit_limit) || 0,

        payment_terms: form.payment_terms, notes: form.notes.trim() || null,
        // Optional hard lock: sales to this customer must carry exactly this
        // salesperson (enforced by DB trigger). Empty = no lock.
        assigned_salesperson_id: form.assigned_salesperson_id || null,
        customer_number: customerNumber, is_active: true,
      }
      if (selected) {
        const { error } = await supabase.from('customers').update(payload).eq('id', selected.id)
        if (error) throw new Error(error.message)
        showToast(`${displayName} updated`)
      } else {
        const { data: made, error } = await supabase.from('customers').insert(payload).select('approval_status').single()
        if (error) throw new Error(error.message)
        showToast((made as any)?.approval_status === 'pending'
          ? `${displayName} saved as ${customerNumber}. Waiting for approval: it cannot be invoiced or sold to until the super admin approves it.`
          : `${displayName} added — ${customerNumber}`)
      }
      setView('list'); invalidateCustomerCache(); load({ force: true }); countPending()
    } catch (err: any) { showToast(err.message || 'Save failed', 'error') }
    finally { setSaving(false) }
  }

  // ── Approve / reject a pending wholesale customer (super admin only) ──
  // The database makes the decision (decide_customer_approval) and refuses
  // anyone else, so these buttons are a convenience, not the lock.
  const decideApproval = async (c: Customer, approve: boolean) => {
    const label = c.company || c.name
    let note: string | null = null
    if (approve) {
      if (!window.confirm(`Approve ${label} as a wholesale customer? They can be invoiced and sold to straight away.`)) return
    } else {
      note = window.prompt(`Reject ${label}? Give the reason. The record is removed from the customer list and cannot be used.`)
      if (note === null) return
      if (!note.trim()) { showToast('A reason is needed to reject a customer', 'error'); return }
    }
    setDeciding(c.id)
    try {
      const { error } = await supabase.rpc('decide_customer_approval', { p_customer: c.id, p_approve: approve, p_note: note })
      if (error) throw new Error(error.message)
      showToast(approve ? `${label} approved` : `${label} rejected`)
      setSelected(null); setView('list'); onLedgerChange?.(null); setRestored(false)
      invalidateCustomerCache(); load({ force: true }); countPending()
    } catch (err: any) { showToast(err.message || 'Could not save the decision', 'error') }
    finally { setDeciding(null) }
  }

  // ── Hide / unhide a wholesale contact ────────────────────────────────
  // Soft-hide: removes the contact from future pickers (Cash Sale, Sales
  // Invoice, batch receipts) but keeps every historical ledger entry,
  // statement, and AR row exactly as it was. Reversible via the same
  // button when "Show hidden" is on.
  const toggleHidden = async (c: Customer) => {
    const goingHidden = !c.is_hidden
    const ok = window.confirm(
      goingHidden
        ? `Hide "${c.company || c.name}" from pickers?\n\nThis only affects new vouchers. Existing AR balance, statements, and reports will continue to show this contact.`
        : `Un-hide "${c.company || c.name}"? It will appear in pickers again.`
    )
    if (!ok) return
    const { error } = await supabase.from('customers').update({ is_hidden: goingHidden }).eq('id', c.id)
    if (error) { showToast(error.message, 'error'); return }
    showToast(goingHidden ? `${c.company || c.name} hidden` : `${c.company || c.name} restored`)
    invalidateCustomerCache(); load({ force: true })
  }

  // ── Delete (hard) ─────────────────────────────────────────────────────
  // We only allow delete when balance == 0 and no historical vouchers
  // reference the customer. Otherwise the FK on customer_ledger_entries
  // would refuse, leaving the user confused. We refuse pre-flight with a
  // clear message and suggest Hide instead.
  const deleteCustomer = async (c: Customer) => {
    if ((c.balance || 0) > 0) {
      showToast(`Cannot delete: ${c.company || c.name} has outstanding balance of ${tzs(c.balance)}. Hide instead, or settle the balance first.`, 'error')
      return
    }
    // Check for ledger entries referencing this customer. A real prior
    // relationship (even if balanced to zero) deserves preservation.
    const { count } = await supabase.from('customer_ledger_entries')
      .select('id', { count: 'exact', head: true }).eq('customer_id', c.id)
    if ((count || 0) > 0) {
      const fallback = window.confirm(
        `${c.company || c.name} has ${count} ledger entries. Deleting would corrupt audit history.\n\nHide instead? (Removes from pickers, preserves all reports.)`
      )
      if (fallback) toggleHidden({ ...c, is_hidden: false })
      return
    }
    const ok = window.confirm(`PERMANENTLY delete "${c.company || c.name}"?\n\nThis cannot be undone. (No history attached, so nothing else will break.)`)
    if (!ok) return
    const { error } = await supabase.from('customers').delete().eq('id', c.id)
    if (error) { showToast(error.message, 'error'); return }
    showToast(`${c.company || c.name} deleted`)
    invalidateCustomerCache(); load({ force: true })
  }

  // Stats
  const totalBalance = customers.reduce((s, c) => s + (c.balance || 0), 0)
  const totalCredit = customers.reduce((s, c) => s + (c.credit_limit || 0), 0)

  // MEMOISED. This used to run on every render, and so did the sort below it,
  // because useTableSort memoises on `rows` and `rows` was a brand new array
  // identity each time. At 1409 contacts that meant a full filter plus a full
  // multi-key sort on every keystroke, every hover, every toast.
  //
  // deferredSearch keeps the input itself responsive: React paints the
  // character you typed immediately and re-runs the list at lower priority,
  // so the box never feels like it is fighting you.
  // Assigned-salesperson filter (wholesale tab). 'none' = unassigned.
  const [spFilter, setSpFilter] = useState('all')
  const deferredSearch = useDeferredValue(search)
  useEffect(() => {
    if (tab !== 'wholesale' || customers.length === 0) { setPastDue({ total: 0, byCust: {} }); setOverdueOnly(false); return }
    ;(async () => {
      try {
        const today = new Date().toISOString().slice(0, 10)
        const ids = customers.map(c => c.id)
        const byCust: Record<string, number> = {}
        // .in() caps around 200 ids comfortably; chunk to stay safe as the
        // wholesale roster grows.
        for (let i = 0; i < ids.length; i += 150) {
          const { data } = await supabase.from('customer_ledger_entries')
            .select('customer_id, remaining_amount')
            .eq('is_open', true).eq('document_type', 'invoice')
            .lt('due_date', today)
            .in('customer_id', ids.slice(i, i + 150))
          for (const e of (data || []) as any[]) {
            byCust[e.customer_id] = (byCust[e.customer_id] || 0) + (e.remaining_amount || 0)
          }
        }
        const total = Object.values(byCust).reduce((a, b) => a + b, 0)
        setPastDue({ total, byCust })
      } catch { setPastDue({ total: 0, byCust: {} }) }
    })()
  }, [customers, tab])

  const filtered = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase()
    return customers.filter(c => {
      // Past-due filter: active when the Total Past Due header button is
      // toggled on (wholesale only).
      if (tab === 'wholesale' && overdueOnly && !(pastDue.byCust[c.id] > 0)) return false
      // On the wholesale tab, hide soft-hidden contacts unless the toggle
      // is on. The cash tab ignores this flag (no hide UI on cash side).
      if ((c.customer_type === 'cash') !== (tab === 'cash')) return false   // never list the other tab's rows
      if (tab === 'wholesale' && !showHidden && c.is_hidden) return false
      if (tab === 'wholesale' && pendingOnly && (c as any).approval_status !== 'pending') return false
      if (tab === 'wholesale') {
        if (segFilter === 'none' ? !!c.business_type : (segFilter !== 'all' && c.business_type !== segFilter)) return false
        if (regionFilter === 'none' ? !!c.region : (regionFilter !== 'all' && c.region !== regionFilter)) return false
      } else if (segFilter !== 'all' && c.segment !== segFilter.toLowerCase()) return false
      if (tab === 'wholesale' && spFilter !== 'all') {
        const sp = (c as any).assigned_salesperson_id || null
        if (spFilter === 'none' ? sp !== null : sp !== spFilter) return false
      }
      if (q && !matchesCustomerSearch(c, q)) return false
      if (tab === 'cash') {
        if (stageFilter === 'unclassified' && c.life_stage) return false
        if (stageFilter !== 'all' && stageFilter !== 'unclassified' && c.life_stage !== stageFilter) return false
        if (showPausedOnly && !c.stage_paused) return false
      }
      return true
    })
  }, [customers, tab, showHidden, segFilter, spFilter, deferredSearch, stageFilter, showPausedOnly, overdueOnly, pastDue, pendingOnly, regionFilter])

  // ── Sort wiring ────────────────────────────────────────────────────────
  // Uses useTableSort: click to sort, shift-click for multi-column.
  // Persisted per-tab so cash and debtors don't fight over the same key.
  // useCallback with no deps: useTableSort lists `accessor` in its memo deps,
  // so a fresh function identity per render invalidated the memo every time
  // and the sort re-ran regardless of whether anything had changed.
  const sortAccessor = useCallback((row: Customer, key: string): unknown => {
    switch (key) {
      case 'customer_number':   return row.customer_number
      case 'name':              return row.name
      case 'company':           return row.company || row.name
      case 'segment':           return row.customer_type === 'cash' ? row.segment : (businessTypeLabel(row.business_type) || 'zzz')   // unclassified sort last
      case 'whatsapp':          return row.whatsapp
      case 'payment_terms':     return creditDays(row)   // sorts shortest to longest credit, not by the letters
      case 'credit_limit':      return row.credit_limit ?? 0
      case 'balance':           return row.balance ?? 0
      case 'last_purchase':     return row.last_purchase_date
      case 'crown_points':      return row.crown_points ?? 0
      case 'life_stage':        return row.life_stage
      default:                  return undefined
    }
  }, [])

  const sortStorageKey = tab === 'cash' ? 'malkia.customers.sort.cash' : 'malkia.customers.sort.wholesale'
  const defaultSort = useMemo(() => [{ key: 'name', direction: 'asc' as const }], [])
  const { sorted: sortedByColumn, sortSpecs, setSortSpecs, onHeaderClick, getSortIndex, getSortDir } =
    useTableSort<Customer>(filtered, { storageKey: sortStorageKey, defaultSort, accessor: sortAccessor })

  // ── Statement (ledger) sorting ────────────────────────────────────────────
  // Click a column heading on a customer's statement to arrange by it; click again to
  // reverse, a third time to go back to the normal order, newest first (Joe, 24 Nov 2026).
  // The running balance is worked out once, in date order, and travels with its row, so
  // each row always shows the balance as it stood after that entry.
  // Not remembered between visits and reset for each customer: a statement should always
  // open newest first.
  const ledgerRows = useMemo(() => {
    let bal = 0
    return [...ledger].reverse().map(e => {
      bal += e.amount
      return { ...e, runningBalance: bal }
    }).reverse()
  }, [ledger])
  const ledgerAccessor = useCallback((row: LedgerEntry & { runningBalance: number }, key: string): unknown => {
    switch (key) {
      case 'date':        return row.posting_date
      case 'ref':         return row.document_ref
      case 'type':        return row.document_type
      case 'description': return (row.description || '').toLowerCase()
      case 'debit':       return row.amount > 0 ? row.amount : null       // rows with no debit go last
      case 'credit':      return row.amount < 0 ? -row.amount : null      // rows with no credit go last
      case 'balance':     return row.runningBalance
      case 'due':         return row.due_date || null
      case 'status': {
        if (row.is_open && row.amount > 0) return row.due_date && new Date(row.due_date) < new Date() ? '1 overdue' : '2 open'
        return row.amount < 0 ? '4 payment' : '3 closed'                   // what needs attention comes first
      }
      default:            return null
    }
  }, [])
  const { sorted: ledgerSorted, sortSpecs: ledgerSortSpecs, onHeaderClick: onLedgerHeaderClick,
          getSortIndex: ledgerSortIndex, getSortDir: ledgerSortDir, clearSort: clearLedgerSort } =
    useTableSort(ledgerRows, { accessor: ledgerAccessor })
  useEffect(() => { clearLedgerSort() }, [selected?.id, clearLedgerSort])

  // keep the chosen column order, but lift names that begin with the search text to the top
  const sorted = useMemo(() => rankBySearch(sortedByColumn, deferredSearch.trim().toLowerCase()), [sortedByColumn, deferredSearch])

  // ── Render window ─────────────────────────────────────────────────────────
  // Each row in this table is roughly fifteen elements with inline style
  // objects and per-row hover handlers. Painting 1409 of them is around
  // twenty thousand nodes, and React re-reconciles all of them on any state
  // change. That is the part that felt slow AFTER the data had arrived.
  //
  // So paint a window and grow it. 120 rows is more than fills any screen;
  // the sentinel row at the bottom pulls in the next 120 as the user scrolls,
  // so nothing is unreachable and there is no page-number UI to learn.
  // Everything above still operates on the FULL filtered set: the counts, the
  // totals, and select-all are unchanged, because a window that quietly
  // shrinks a bulk WhatsApp send would be a much worse bug than a slow list.
  const WINDOW_STEP = isMobile ? 48 : 120
  // A remembered place (see leaveList) keeps its rows painted so the list can
  // be put back where it was; otherwise every change of filter starts small.
  const keptRows = () => (listPlace && listPlace.tab === tab ? Math.max(WINDOW_STEP, listPlace.rows) : WINDOW_STEP)
  const [windowSize, setWindowSize] = useState(keptRows)
  useEffect(() => { setWindowSize(keptRows()) }, [WINDOW_STEP, tab, deferredSearch, segFilter, spFilter, stageFilter, showPausedOnly, showHidden, overdueOnly, pendingOnly, regionFilter])
  // ── Export (current filtered + sorted view) ────────────────────────────
  // Excel via the xlsx dependency; PDF via a print window (the browser's
  // "Save as PDF"), which needs no extra library and matches how invoices
  // are printed elsewhere in the app.
  const exportRows = () => sorted.map(c => ({
    Number: c.customer_number || '',
    Name: c.name,
    Company: c.company || '',
    Contact: (c as any).contact_person || '',
    ...(c.customer_type === 'cash'
      ? { Segment: c.segment || '' }
      : { 'Business Type': businessTypeLabel(c.business_type), Region: c.region || '', Area: c.area || '' }),
    WhatsApp: c.whatsapp || '',
    Terms: c.payment_terms || '',
    'Credit Limit': c.credit_limit || 0,
    Balance: (c as any).balance ?? '',
    Salesperson: salespeople.find(s => s.id === (c as any).assigned_salesperson_id)?.full_name || '',
    'Last Purchase': (c as any).last_purchase_date || '',
  }))
  const exportExcel = async () => {
    const XLSX = await import('xlsx')
    const ws = XLSX.utils.json_to_sheet(exportRows())
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, ws, tab === 'cash' ? 'Cash Customers' : 'Wholesale')
    XLSX.writeFile(wb, `customers-${tab}-${new Date().toISOString().slice(0, 10)}.xlsx`)
  }
  const exportPdf = () => {
    const rows = exportRows()
    const th = Object.keys(rows[0] || { Name: '' })
    const w = window.open('', '_blank')
    if (!w) return
    w.document.write(`<html><head><title>Customers — ${tab}</title><style>
      body{font-family:Arial,sans-serif;font-size:11px;margin:24px}
      h2{margin:0 0 2px} .sub{color:#666;font-size:10px;margin-bottom:14px}
      table{border-collapse:collapse;width:100%} th,td{border:1px solid #ccc;padding:4px 6px;text-align:left}
      th{background:#f2f2f2} td.num{text-align:right;font-variant-numeric:tabular-nums}
      @media print{ body{margin:8mm} }
    </style></head><body>
      <h2>Malkia Wellness Group — Customers (${tab === 'cash' ? 'Cash' : 'Wholesale'})</h2>
      <div class="sub">${rows.length} customers · exported ${new Date().toLocaleString()}</div>
      <table><thead><tr>${th.map(h => `<th>${h}</th>`).join('')}</tr></thead>
      <tbody>${rows.map(r => `<tr>${th.map(h => `<td class="${typeof (r as any)[h] === 'number' ? 'num' : ''}">${typeof (r as any)[h] === 'number' ? (r as any)[h].toLocaleString() : String((r as any)[h])}</td>`).join('')}</tr>`).join('')}</tbody></table>
      <script>window.onload = () => window.print()</` + `script></body></html>`)
    w.document.close()
  }

  const visible = useMemo(() => sorted.slice(0, windowSize), [sorted, windowSize])
  const hiddenCount = sorted.length - visible.length

  const sentinelRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = sentinelRef.current
    if (!el || hiddenCount <= 0) return
    const io = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) setWindowSize(n => n + WINDOW_STEP)
    }, { rootMargin: '400px' })
    io.observe(el)
    return () => io.disconnect()
  }, [hiddenCount, view, loading, WINDOW_STEP])

  // (The statement's running balance is worked out in ledgerRows above, with its sorting.)

  const openInvoices = ledger.filter(e => e.is_open && e.amount > 0)
  const totalOutstanding = openInvoices.reduce((s, e) => s + e.remaining_amount, 0)

  // ── CASH CUSTOMER DETAIL (CRM-focused page) ─────────────────────────────
  // Cash customers (B2C / moms) get the loyalty-and-marketing CRM view
  // (purchase history, top products, life-stage migration, notes).
  // Debtors (wholesale / resellers) keep the credit-focused ledger view below.
  const waDialog = waCustomer && <ContactWhatsAppDialog key={waCustomer.id} customer={waCustomer}
    onClose={() => setWaCustomer(null)}
    onSent={() => { setWaCustomer(null); showToast('Message accepted. Track delivery in the WhatsApp Inbox.') }}
    onTemplates={onNav ? () => { setWaCustomer(null); onNav('wa-templates') } : undefined} />

  if (view === 'restoring') {
    return (
      <div className="page" style={{ padding: '80px 0', textAlign: 'center', color: 'var(--text3)', fontSize: 13 }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>
          Reopening profile…
        </div>
      </div>
    )
  }

  if (view === 'ledger' && selected && selected.customer_type === 'cash') {
    return (
      <CashCustomerDetail
        customerId={selected.id}
        onBack={() => { if (onCloseLedger) { onCloseLedger(); return } setView('list') }}
        onViewStatement={onViewStatement}
        {...(onNav ? { onNav } : {})}
      />
    )
  }

  // ── LEDGER VIEW ─────────────────────────────────────────────────────────
  if (view === 'ledger' && selected) {
    const selectedPending = (selected as any).approval_status === 'pending'
    const rows = ledgerSorted
    const creditUsedPct = selected.credit_limit > 0 ? Math.min(100, Math.round((selected.balance / selected.credit_limit) * 100)) : 0

    // Release a credit hold (super admin only). Records the balance and worst
    // overdue days at release time so the gate (flavor 2b) only re-arms if the
    // account materially worsens past these markers.
    const releaseHold = async () => {
      try {
        const { data: csRows } = await supabase.rpc('credit_status', { p_customer: selected.id })
        const cs = Array.isArray(csRows) ? csRows[0] : csRows
        const { error } = await supabase.from('customers').update({
          credit_hold: false,
          credit_hold_reason: null,
          credit_hold_released_balance: selected.balance || 0,
          credit_hold_released_overdue_days: cs ? Number(cs.worst_overdue_days || 0) : 0,
          credit_hold_released_at: new Date().toISOString(),
        }).eq('id', selected.id)
        if (error) { showToast('Could not release hold: ' + error.message, 'error'); return }
        showToast('Credit hold released. This customer can be invoiced until their balance or overdue worsens.', 'success')
        setSelected({ ...selected, credit_hold: false, credit_hold_reason: null })
      } catch (e: any) {
        showToast('Could not release hold: ' + (e?.message || 'unknown'), 'error')
      }
    }

    return (
      <div className="page customer-ledger-page">
        <div className="page-header">
          <div className="customer-ledger-heading" style={{ display:'flex',alignItems:'center',gap:12 }}>
            <button className="btn btn-ghost btn-sm" title="Back to the customer list" style={{ display:'flex',alignItems:'center',gap:6,whiteSpace:'nowrap',fontWeight:600,color:'var(--text)' }} onClick={() => { if (onCloseLedger) { onCloseLedger(); return } setView('list'); onLedgerChange?.(null); setRestored(false) }}>
              <Ic n="back" s={15} /> Back to Customers
            </button>
            <div style={{ width:1,height:24,background:'var(--border)' }}></div>
            <div>
              <div style={{ display:'flex',alignItems:'center',gap:10 }}>
                <span style={{ fontFamily:'var(--mono)',fontSize:11,color:'var(--accent)',background:'var(--accent-dim)',padding:'2px 8px',borderRadius:4 }}>{selected.customer_number}</span>
                <div className="page-title" style={{ margin:0 }}>{selected.name}</div>
                <span className="pill pill-gray" style={{ fontSize:9,textTransform:'uppercase' }}>{businessTypeLabel(selected.business_type) || 'Type not set'}</span>
                {selected.region && <span className="pill pill-gray" style={{ fontSize:9,textTransform:'uppercase' }}>{selected.area ? `${selected.area}, ${selected.region}` : selected.region}</span>}
              </div>
              <div className="page-sub">{selected.company || (selected.customer_type === 'cash' ? 'Cash Customer' : 'Debtor')} · {ledger.length} entries</div>
            </div>
          </div>
          <div className="page-actions">
            {canEditFor(selected) && (
              <button className="btn btn-ghost btn-sm" style={{ display:'flex',alignItems:'center',gap:6 }} onClick={() => openEdit(selected)}>
                <Ic n="edit" s={13} /> Edit
              </button>
            )}
            {onViewStatement && (
              <button className="btn btn-primary btn-sm" style={{ display:'flex',alignItems:'center',gap:6 }}
                onClick={() => onViewStatement(selected.id)}>
                <svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                  <polyline points="14 2 14 8 20 8"/>
                  <line x1="16" y1="13" x2="8" y2="13"/>
                  <line x1="16" y1="17" x2="8" y2="17"/>
                </svg>
                View Statement
              </button>
            )}
            {onReceipt && (selected.balance || 0) > 0 && !selectedPending && (
              <button className="btn btn-primary btn-sm" style={{ display:'flex',alignItems:'center',gap:6 }}
                onClick={() => onReceipt(selected.id)} title="Record a receipt against this balance">
                <svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                  <path d="M4 3h16v18l-3-2-2 2-3-2-3 2-2-2-3 2z"/><line x1="8" y1="8" x2="16" y2="8"/><line x1="8" y1="12" x2="16" y2="12"/>
                </svg>
                Receipt
              </button>
            )}
            {!selectedPending && (
            <button type="button" className="btn btn-ghost btn-sm" style={{ display:'flex',alignItems:'center',gap:6,color:'#17884c' }}
              onClick={() => setWaCustomer(selected)}>
              <Ic n="wa" s={13} /> WhatsApp
            </button>
            )}
            {selected.customer_type === 'wholesale' && (selected.balance || 0) > 0 && (
              <button className="btn btn-ghost btn-sm" onClick={sendReminderShortcut}
                style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--yellow)' }}
                title="Open WhatsApp with a payment reminder for this customer's most pressing open invoice (logged like the Reminders page)">
                <svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24">
                  <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>
                </svg>
                Remind
              </button>
            )}
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowMatching(true)}
              title="See which invoices each payment and credit note was used on, and put it right">
              Matching
            </button>
          </div>
        </div>

        {waDialog}
        {showMatching && (
          <CustomerMatching customerId={selected.id} customerName={selected.company || selected.name}
            onClose={() => setShowMatching(false)} onChanged={() => { openLedger(selected) }} />
        )}

        {/* Credit hold banner (migration 056). Shows when a customer is held;
            a super admin releases it here, which is the only way to unblock
            invoicing for this customer. */}
        {selectedPending && (
          <div className="card" style={{ marginBottom: 14, padding: '14px 16px', border: '1px solid #f59e0b66', background: '#f59e0b12', display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap' }}>
            <svg width="20" height="20" fill="none" stroke="#f59e0b" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" style={{ flexShrink: 0 }}>
              <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
            </svg>
            <div style={{ flex: 1, minWidth: 220 }}>
              <div style={{ fontWeight: 800, fontSize: 13 }}>Waiting for approval</div>
              <div style={{ fontSize: 12, color: 'var(--text2, var(--text3))', marginTop: 2 }}>
                {isApprover
                  ? 'Check the details below, then approve or reject. Until you approve, nobody can invoice, sell to, take a receipt from or message this customer.'
                  : 'This customer cannot be invoiced, sold to, receipted or messaged until the super admin approves it.'}
                {(selected as any).approval_requested_at && <span style={{ color: 'var(--text3)' }}> Added {new Date((selected as any).approval_requested_at).toLocaleString()}.</span>}
              </div>
            </div>
            {isApprover && (
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn btn-primary btn-sm" disabled={deciding !== null} onClick={() => decideApproval(selected, true)}
                  style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"/></svg>
                  {deciding === selected.id ? 'Saving…' : 'Approve'}
                </button>
                <button className="btn btn-ghost btn-sm" disabled={deciding !== null} onClick={() => decideApproval(selected, false)}
                  style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--red)' }}>
                  <svg width="13" height="13" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
                  Reject
                </button>
              </div>
            )}
          </div>
        )}

        {selected.credit_hold && (
          <div style={{ marginBottom:16, padding:'14px 18px', background:'rgba(239,68,68,.10)', border:'1px solid var(--red)', borderRadius:12, display:'flex', alignItems:'center', justifyContent:'space-between', gap:16 }}>
            <div>
              <div style={{ fontWeight:800, color:'var(--red)', fontSize:14, marginBottom:4 }}>⛔ Credit Hold — invoicing blocked</div>
              <div style={{ color:'var(--text2)', fontSize:12.5 }}>
                {selected.credit_hold_reason || 'This customer is on credit hold.'}
                {selected.credit_hold_at && <span style={{ color:'var(--text3)' }}> · held {new Date(selected.credit_hold_at).toLocaleDateString()}</span>}
              </div>
              <div style={{ color:'var(--text3)', fontSize:11, marginTop:4 }}>
                No one can post a sales invoice to this customer until a manager releases the hold.
              </div>
            </div>
            {isSuper ? (
              <button className="btn btn-sm" style={{ background:'var(--red)', color:'#fff', fontWeight:700, whiteSpace:'nowrap' }} onClick={releaseHold}>
                Release hold
              </button>
            ) : (
              <span style={{ fontSize:11, color:'var(--text3)', fontStyle:'italic', whiteSpace:'nowrap' }}>Manager approval required</span>
            )}
          </div>
        )}

        {/* Customer summary */}
        <div className="mobile-metric-grid" style={{ background:'linear-gradient(135deg,rgba(10,10,10,1) 0%,rgba(25,25,25,1) 100%)',border:'1px solid rgba(255,255,255,.06)',borderRadius:14,padding:'14px 22px',marginBottom:12,display:'grid',gridTemplateColumns:'repeat(5,1fr)',gap:16 }}>
          {[
            { label:'Outstanding Balance', val: tzs(selected.balance || 0), color: (selected.balance||0) > 0 ? 'var(--red)' : 'var(--green)' },
            // This card is always dark, in the light theme too, so these two use a fixed light
            // colour. var(--text) is near-black in the light theme and made them unreadable.
            { label:'Credit Limit', val: selected.credit_limit > 0 ? tzs(selected.credit_limit) : 'Unlimited', color:'#F2F2F2' },
            { label:'Credit Period', val: selected.customer_type === 'cash' ? '—' : creditPeriodLabel(selected), color:'#F2F2F2' },
            { label:'Crown Points', val: (selected.crown_points||0).toLocaleString(), color:'var(--yellow)' },
            { label:'Last Purchase', val: selected.last_purchase_date || '—', color:'#B5B5B5' },
          ].map(item => (
            <div key={item.label}>
              <div style={{ fontSize:9,fontFamily:'var(--mono)',color:'#8A8A8A',textTransform:'uppercase',letterSpacing:1,marginBottom:6 }}>{item.label}</div>
              <div style={{ fontFamily:'var(--mono)',fontSize:14,fontWeight:700,color:item.color }}>{item.val}</div>
            </div>
          ))}
        </div>

        {/* Credit used and open invoices, as two slim strips side by side (one line each),
            so the statement below starts higher on the screen (Joe, 24 Nov 2026). Each
            appears on the same conditions as before; with only one, it takes the full width. */}
        {((selected.customer_type !== 'cash' && selected.credit_limit > 0) || openInvoices.length > 0) && (
          <div style={{ display:'flex',gap:10,flexWrap:'wrap',marginBottom:12 }}>
            {/* Credit usage — wholesale contacts (and legacy debtor rows) */}
            {selected.customer_type !== 'cash' && selected.credit_limit > 0 && (
              <div style={{ flex:'1 1 380px',minWidth:0,background:'var(--surface2)',border:'1px solid var(--border)',borderRadius:10,padding:'8px 14px',display:'flex',alignItems:'center',gap:12,flexWrap:'wrap' }}>
                <span style={{ fontSize:12,color:'var(--text3)',whiteSpace:'nowrap' }}>Credit used <b style={{ fontFamily:'var(--mono)',color:creditUsedPct > 80 ? 'var(--red)' : 'var(--accent)' }}>{creditUsedPct}%</b></span>
                <div style={{ flex:'1 1 80px',height:6,background:'var(--surface3)',borderRadius:3,overflow:'hidden' }}>
                  <div style={{ height:'100%',width:`${creditUsedPct}%`,background:creditUsedPct>80?'var(--red)':creditUsedPct>60?'var(--yellow)':'var(--green)',borderRadius:3,transition:'width .3s' }}></div>
                </div>
                <span style={{ fontSize:11,fontFamily:'var(--mono)',color:'var(--text3)',whiteSpace:'nowrap' }}>
                  Used {tzs(selected.balance||0)} · Available {tzs(Math.max(0,selected.credit_limit-(selected.balance||0)))}
                </span>
              </div>
            )}

            {/* Open invoices summary */}
            {openInvoices.length > 0 && (
              <div style={{ flex:'1 1 300px',minWidth:0,background:'rgba(255,71,87,.06)',border:'1px solid rgba(255,71,87,.2)',borderRadius:10,padding:'8px 14px',display:'flex',alignItems:'center',gap:10,flexWrap:'wrap' }}>
                <span style={{ fontSize:13,fontWeight:600,color:'var(--red)',whiteSpace:'nowrap' }}>{openInvoices.length} Open Invoice{openInvoices.length>1?'s':''}</span>
                <span style={{ fontSize:11,color:'var(--text3)',whiteSpace:'nowrap' }}>Total outstanding: <span style={{ fontFamily:'var(--mono)',fontWeight:700,color:'var(--red)' }}>{tzs(totalOutstanding)}</span></span>
                <span style={{ fontSize:10,color:'var(--text3)',marginLeft:'auto',whiteSpace:'nowrap' }}>Highlighted below</span>
              </div>
            )}
          </div>
        )}

        {/* Ledger table */}
        <div className="card">
          {loadingLedger ? (
            <div style={{ textAlign:'center',padding:'40px 0',color:'var(--text3)' }}>Loading ledger…</div>
          ) : rows.length === 0 ? (
            <div style={{ textAlign:'center',padding:'40px 0',color:'var(--text3)' }}>No ledger entries yet.</div>
          ) : (
            <div className="table-wrap cust-ledger" role="region" aria-label="Customer ledger entries" tabIndex={0}>
              {/* Compact rows: dates, references and amounts stay on one line and the cells
                  are tighter, so more of the statement fits on screen (Joe, 24 Nov 2026).
                  Before this, "RCP-10-1767" and "TZS 1,080,000" each broke over 2-3 lines. */}
              <style>{`.cust-ledger table { width: 100% }
.cust-ledger th, .cust-ledger td { padding: 6px 8px !important; white-space: nowrap; line-height: 1.3 }
.cust-ledger th { padding-top: 8px !important; padding-bottom: 8px !important }`}</style>
              {ledgerSortSpecs.length > 0 && (
                <div style={{ display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',padding:'6px 10px',fontSize:11,color:'var(--text3)',background:'var(--surface2)',borderBottom:'1px solid var(--border)' }}>
                  <span>Arranged by {ledgerSortSpecs.map(sp => `${({ date:'date', ref:'reference', type:'type', description:'description', debit:'debit', credit:'credit', balance:'balance', due:'due date', status:'status' } as Record<string,string>)[sp.key] || sp.key} ${sp.direction === 'asc' ? '↑' : '↓'}`).join(', then ')}. The Balance column still shows the balance after each entry in date order.</span>
                  <button className="btn btn-ghost btn-sm" style={{ fontSize:11,marginLeft:'auto' }} onClick={clearLedgerSort}>Back to newest first</button>
                </div>
              )}
              <table>
                <thead>
                  <tr>
                    {([['Date','date'],['Ref','ref'],['Type','type'],['Description','description']] as const).map(([l, k]) =>
                      <SortableTh key={k} label={l} sortKey={k} onHeaderClick={onLedgerHeaderClick} getSortIndex={ledgerSortIndex} getSortDir={ledgerSortDir} />)}
                    {([['Debit','debit'],['Credit','credit'],['Balance','balance']] as const).map(([l, k]) =>
                      <SortableTh key={k} label={l} sortKey={k} align="right" onHeaderClick={onLedgerHeaderClick} getSortIndex={ledgerSortIndex} getSortDir={ledgerSortDir} />)}
                    {([['Due Date','due'],['Status','status']] as const).map(([l, k]) =>
                      <SortableTh key={k} label={l} sortKey={k} onHeaderClick={onLedgerHeaderClick} getSortIndex={ledgerSortIndex} getSortDir={ledgerSortDir} />)}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((e, i) => {
                    const isOpen = e.is_open && e.amount > 0
                    const isOverdue = e.due_date && new Date(e.due_date) < new Date() && e.is_open
                    // Only invoices drill down. Receipts and credit notes render
                    // from different templates — clicking them would show a lie.
                    const canPreview = e.document_type === 'invoice' && !!e.document_ref
                    return (
                      <tr key={e.id || i}
                        onClick={() => { if (canPreview) invoicePreview.openByRef(e.document_ref) }}
                        title={canPreview ? `View invoice ${e.document_ref}` : undefined}
                        style={{
                          background: isOverdue ? 'rgba(255,71,87,.04)' : isOpen ? 'rgba(212,135,74,.04)' : 'transparent',
                          cursor: canPreview ? 'pointer' : 'default',
                        }}>
                        <td className="td-mono" style={{ fontSize:11,color:'var(--text3)' }}>{e.posting_date}</td>
                        <td className="td-mono" style={{ fontSize:11,fontWeight:700,color:docStyle(e.document_type).color }}>
                          {e.document_ref}
                          {canPreview && (
                            <span style={{ marginLeft:5,fontSize:9,color:'var(--text3)',fontWeight:400 }}>↗</span>
                          )}
                        </td>
                        <td><span className="pill" style={{ fontSize:9,color:docStyle(e.document_type).color,background:docStyle(e.document_type).color+'1F',border:`1px solid ${docStyle(e.document_type).color}40` }}>{docStyle(e.document_type).label}</span></td>
                        <td title={e.description || undefined} style={{ fontSize:11,color:'var(--text3)',width:'100%',maxWidth:0,minWidth:120,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap' }}>{e.description}</td>
                        <td className="td-right td-mono" style={{ color:'var(--red)',fontSize:12 }}>{e.amount > 0 ? tzs(e.amount) : '—'}</td>
                        <td className="td-right td-mono" style={{ color:'var(--green)',fontSize:12 }}>{e.amount < 0 ? tzs(Math.abs(e.amount)) : '—'}</td>
                        <td className="td-right td-mono" style={{ fontWeight:700,fontSize:13,color:(e as any).runningBalance > 0 ? 'var(--red)' : 'var(--green)' }}>
                          {tzs(Math.abs((e as any).runningBalance))}
                          <span style={{ fontSize:9,marginLeft:4,color:'var(--text3)' }}>{(e as any).runningBalance > 0 ? 'DR' : 'CR'}</span>
                        </td>
                        <td className="td-mono" style={{ fontSize:10,color: isOverdue ? 'var(--red)' : 'var(--text3)' }}>{e.due_date || '—'}</td>
                        <td>
                          {e.is_open && e.amount > 0
                            ? <span className="pill pill-amber" style={{ fontSize:9 }}>{isOverdue ? 'Overdue' : 'Open'}</span>
                            : e.amount < 0
                            ? <span className="pill pill-green" style={{ fontSize:9 }}>Payment</span>
                            : <span className="pill pill-gray" style={{ fontSize:9 }}>Closed</span>
                          }
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr style={{ background:'var(--surface2)',fontWeight:800 }}>
                    <td colSpan={4} style={{ fontFamily:'var(--mono)',fontSize:11,color:'var(--text3)',textTransform:'uppercase' }}>Closing Balance</td>
                    <td colSpan={3} className="td-right td-mono" style={{ color: (selected.balance||0) > 0 ? 'var(--red)' : 'var(--green)',fontSize:15,fontWeight:800 }}>
                      {tzs(Math.abs(selected.balance||0))} {(selected.balance||0) > 0 ? 'DR' : 'CR'}
                    </td>
                    <td colSpan={2}></td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </div>

        {/* Invoice drill-down. Loading and error are surfaced, never swallowed. */}
        {invoicePreview.loading && (
          <div style={{ position:'fixed',inset:0,background:'rgba(0,0,0,.7)',display:'flex',alignItems:'center',justifyContent:'center',zIndex:9999,color:'var(--text3)',fontFamily:'var(--mono)',fontSize:12 }}>
            Loading invoice…
          </div>
        )}
        <InvoicePreviewModal
          voucher={invoicePreview.voucher}
          settings={invoicePreview.settings}
          onClose={invoicePreview.close}
          domId="customer-ledger-invoice-preview"
        />
        {invoicePreview.error && (
          <Toast message={invoicePreview.error} type="error" onClose={invoicePreview.close} />
        )}

        {toast && <Toast message={toast} type={toastType} onClose={() => setToast('')} />}
      </div>
    )
  }

  // ── FORM VIEW ────────────────────────────────────────────────────────────
  if (view === 'classify') {
    return (
      <>
        <WholesaleClassify
          customers={customers.filter(c => c.customer_type !== 'cash' && c.is_active !== false)}
          onClose={() => setView('list')}
          onSaved={() => { setView('list'); invalidateCustomerCache(); load({ force: true }) }}
          showToast={showToast} />
        {toast && <Toast message={toast} type={toastType} onClose={() => setToast('')} />}
      </>
    )
  }

  if (view === 'form') {
    // Treat legacy 'debtor' the same as the canonical 'wholesale' on the
    // form. On save we coerce to 'wholesale', completing the migration row
    // by row as the user touches existing records.
    const isWholesale = form.customer_type !== 'cash'
    // Form select needs to render with one of the two canonical values
    // even if the underlying record still has 'debtor'.
    const formTypeValue = form.customer_type === 'debtor' ? 'wholesale' : form.customer_type
    return (
      <div className="page">
        <div className="page-header">
          <div style={{ display:'flex',alignItems:'center',gap:12 }}>
            <button className="btn btn-ghost btn-sm" title="Back to the customer list" style={{ display:'flex',alignItems:'center',gap:6,whiteSpace:'nowrap',fontWeight:600,color:'var(--text)' }} onClick={() => setView('list')}>
              <Ic n="back" s={15} /> Back to Customers
            </button>
            <div style={{ width:1,height:24,background:'var(--border)' }}></div>
            <div className="page-title">{selected ? `Edit — ${selected.name}` : `Add ${isWholesale ? 'Wholesale Contact' : 'Cash Contact'}`}</div>
          </div>
          <div className="page-actions">
            <button className="btn btn-ghost" onClick={() => setView('list')}>Cancel</button>
            <button className="btn btn-primary" onClick={save} disabled={saving || (form.customer_type !== 'cash' && (selected ? !canEditCustomers : !canCreateCustomers))}>{saving ? 'Saving…' : selected ? 'Save Changes' : 'Add Customer'}</button>
          </div>
        </div>

        <div className="grid g2" style={{ gap:20 }}>
          <div className="card">
            <div className="card-title" style={{ marginBottom:16 }}>Customer Details</div>
            <div className="form-row">
              <FG label="Customer Type" req>
                <select className="form-input" value={formTypeValue} onChange={e => { setF('customer_type', e.target.value); setF('segment', e.target.value==='cash'?'Retail':'Corporate') }}>
                  <option value="cash">Cash Contact (Dar HQ)</option>
                  <option value="wholesale">Wholesale Contact</option>
                </select>
              </FG>
              {isWholesale ? (
                <FG label="Business Type" req>
                  <select className="form-input" value={form.business_type} onChange={e => setF('business_type', e.target.value)}>
                    <option value="">Choose…</option>
                    {BUSINESS_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                  </select>
                </FG>
              ) : (
                <FG label="Segment" req>
                  <select className="form-input" value={form.segment} onChange={e => setF('segment', e.target.value)}>
                    {SEGMENTS[(formTypeValue as 'cash'|'wholesale')].map(s => <option key={s}>{s}</option>)}
                  </select>
                </FG>
              )}
            </div>
            {isWholesale ? (
              <>
                <FG label="Company / Organization" req><input className="form-input" placeholder="e.g. Aga Khan Health Services" value={form.company} onChange={e => setF('company', e.target.value)} /></FG>
                <FG label="Contact Person" req><input className="form-input" placeholder="e.g. Dr. Sarah Kimani" value={(form as any).contact_person || ''} onChange={e => setF('contact_person', e.target.value)} /></FG>
              </>
            ) : (
              <FG label="Full Name" req><input className="form-input" placeholder="e.g. Mama Fatuma Hassan" value={form.name} onChange={e => setF('name', e.target.value)} /></FG>
            )}
            <div className="form-row">
              <FG label={`WhatsApp Number${!isWholesale?' (required)':''}`}>
                <input className="form-input" placeholder="+255 7XX XXX XXX" value={form.whatsapp} onChange={e => setF('whatsapp', e.target.value)} />
              </FG>
              <FG label={isWholesale ? 'Office Phone' : 'Email'}>
                {isWholesale
                  ? <input className="form-input" placeholder="+255 22 XXX XXXX" value={(form as any).phone || ''} onChange={e => setF('phone', e.target.value)} />
                  : <input className="form-input" placeholder="email@example.com" value={form.email} onChange={e => setF('email', e.target.value)} />}
              </FG>
            </div>
            {isWholesale && (
              <>
                <FG label="Email">
                  <input className="form-input" placeholder="accounts@example.co.tz" value={form.email} onChange={e => setF('email', e.target.value)} />
                </FG>
                <div className="form-row">
                  <FG label="TIN Number">
                    <input className="form-input" placeholder="123-456-789 (TRA)" style={{ fontFamily:'var(--mono)' }}
                      title="Tanzania Revenue Authority TIN — 9 digits, NNN-NNN-NNN"
                      value={(form as any).tin_number || ''} onChange={e => setF('tin_number', e.target.value)} />
                  </FG>
                  <FG label="Physical Address">
                    <input className="form-input" placeholder="Plot 45, Masaki, Dar es Salaam"
                      title="Used on invoices and statements"
                      value={(form as any).address || ''} onChange={e => setF('address', e.target.value)} />
                  </FG>
                </div>
                <div className="form-row">
                  <FG label="Region" req>
                    <select className="form-input" value={form.region} title="Used to group customers for follow-up, visits and sales by region"
                      onChange={e => { setF('region', e.target.value); if (e.target.value !== DAR) setF('area', '') }}>
                      <option value="">Choose…</option>
                      {REGIONS.map(r => <option key={r} value={r}>{r}</option>)}
                    </select>
                  </FG>
                  <FG label="Area (Dar es Salaam only)">
                    <select className="form-input" value={form.region === DAR ? form.area : ''} disabled={form.region !== DAR}
                      onChange={e => setF('area', e.target.value)}>
                      <option value="">{form.region === DAR ? 'Choose…' : 'Not needed outside Dar'}</option>
                      {DAR_AREAS.map(a => <option key={a} value={a}>{a}</option>)}
                    </select>
                  </FG>
                </div>
              </>
            )}
            <FG label="Notes"><textarea className="form-input" rows={2} style={{ resize:'none' }} value={form.notes} onChange={e => setF('notes', e.target.value)} /></FG>
          </div>

          <div style={{ display:'flex',flexDirection:'column',gap:16 }}>
            {isWholesale && (
              <div className="card">
                <div className="card-title" style={{ marginBottom:14 }}>Credit Terms</div>
                <div className="form-row">
                  <FG label="Credit Limit (TZS)">
                    <input type="number" className="form-input" style={{ fontFamily:'var(--mono)' }} value={form.credit_limit} onChange={e => setF('credit_limit', e.target.value)} placeholder="0 = unlimited" />
                  </FG>
                  <FG label="Payment Terms">
                    <select className="form-input" value={form.payment_terms} onChange={e => setF('payment_terms', e.target.value)}>
                      {PAYMENT_TERMS.map(t => <option key={t}>{t}</option>)}
                    </select>
                  </FG>
                </div>
                <div style={{ fontSize:11, color:'var(--text3)', marginTop:-6 }}>
                  Due date is set automatically from the payment terms{(() => { const d = parseInt(String(form.payment_terms||'').replace(/\D/g,'')) || 0; return d > 0 ? ` (${d} days)` : ' (due on delivery)'; })()}.
                </div>
                <FG label="Assigned Salesperson (optional)">
                  <select className="form-input" value={form.assigned_salesperson_id} onChange={e => setF('assigned_salesperson_id', e.target.value)}>
                    <option value="">— No lock: pick freely on each invoice —</option>
                    {salespeople.map(s => <option key={s.id} value={s.id}>{spLabel(s)}</option>)}
                  </select>
                </FG>
                <div style={{ background:'var(--surface2)',borderRadius:8,padding:'10px 12px',fontSize:11,color:'var(--text3)',marginTop:8 }}>
                  Set credit limit to 0 for unlimited credit. Wholesale contacts can prepay, COD, or take credit — credit terms only matter when the contact actually buys on terms.
                </div>
              </div>
            )}

            {!isWholesale && (
              <div className="card" style={{ background:'rgba(37,211,102,.06)',border:'1px solid rgba(37,211,102,.15)' }}>
                <div className="card-title" style={{ marginBottom:8 }}>Cash Contact Note</div>
                <div style={{ fontSize:12,color:'var(--text3)',lineHeight:1.7 }}>
                  This contact is linked to the <strong>Dar HQ Cash Sales (DAR502)</strong> master account.<br/>
                  WhatsApp number is the unique identifier — used for CRM, receipt sending, and loyalty tracking.<br/>
                  No credit terms needed — all transactions are cash at point of sale.
                </div>
              </div>
            )}

            {selected && (
              <div className="card">
                <div className="card-title" style={{ marginBottom:12 }}>Account Info</div>
                {[
                  { label:'Customer Number', val: selected.customer_number },
                  { label:'Balance', val: tzs(selected.balance||0) },
                  { label:'Crown Points', val: (selected.crown_points||0).toLocaleString() },
                  { label:'Last Purchase', val: selected.last_purchase_date||'—' },
                ].map(item => (
                  <div key={item.label} style={{ display:'flex',justifyContent:'space-between',padding:'8px 0',borderBottom:'1px solid var(--border)',fontSize:12 }}>
                    <span style={{ color:'var(--text3)' }}>{item.label}</span>
                    <span style={{ fontFamily:'var(--mono)',fontWeight:600 }}>{item.val}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
        {toast && <Toast message={toast} type={toastType} onClose={() => setToast('')} />}
      </div>
    )
  }

  // ── LIST VIEW ────────────────────────────────────────────────────────────
  const mobileSortOptions = [
    { key: tab === 'cash' ? 'name' : 'company', direction: 'asc', label: 'Name A–Z' },
    { key: tab === 'cash' ? 'name' : 'company', direction: 'desc', label: 'Name Z–A' },
    { key: 'balance', direction: 'desc', label: 'Highest balance' },
    { key: 'last_purchase', direction: 'desc', label: 'Most recent purchase' },
  ] as const
  const mobileSort = mobileSortOptions.find(option =>
    sortSpecs.length === 1 && option.key === sortSpecs[0].key && option.direction === sortSpecs[0].direction
  )
  const mobileSortValue = mobileSort ? `${mobileSort.key}:${mobileSort.direction}` : ''
  const allVisibleSelected = sorted.length > 0 && sorted.every(c => c.id && selectedIds.has(c.id))
  const canAddContact = tab === 'cash' || canCreateCustomers
  const addContactLabel = tab === 'cash' ? 'Add contact' : 'Add wholesale contact'
  const refreshCustomers = () => { invalidateCustomerCache(); load({ force: true }) }
  const accountSummary = (
    <>
      {onNav && (
        <div className="shortcut-bar">
          {[
            { icon: 'M3 3h2l.4 2M7 13h10l4-8H5.4M7 13L5.4 5M7 13l-2.293 2.293c-.63.63-.184 1.707.707 1.707H17m0 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4zm-8 2a2 2 0 1 0 0 4 2 2 0 0 0 0-4z', label: 'Cash Sale', page: 'cash-sale' as Page },
            { icon: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z M14 2v6h6 M16 13H8 M16 17H8 M10 9H8', label: 'Sales Invoice', page: 'sales-invoice' as Page },
            // Receipt Voucher sits next to Sales Invoice because it's the
            // counterpart: invoice creates AR, receipt settles it. Clerks
            // looking at a customer with an open balance can jump straight
            // here to take payment (single or batch mode).
            { icon: 'M12 5v14M5 12h14', label: 'Receipt Voucher', page: 'cash-receipt' as Page },
            { icon: 'M18 20V10M12 20V4M6 20v-6', label: 'AR Aging', page: 'ar-aging' as Page },
            { icon: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01', label: 'Sales Register', page: 'sales-register' as Page },
            { icon: 'M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5', label: 'CRM Hub', page: 'crm-hub' as Page },
          ].map((s, i) => (
            <button key={i} className="shortcut-btn" onClick={() => onNav(s.page)}>
              <svg width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" style={{ flexShrink: 0 }}><path d={s.icon}/></svg>
              {s.label}
              <svg width="10" height="10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24"><polyline points="9 18 15 12 9 6"/></svg>
            </button>
          ))}
        </div>
      )}
      {/* Master account banner */}
      <div className="customer-account-banner" style={{ background:'linear-gradient(135deg,rgba(133,194,190,.08) 0%,rgba(133,194,190,.04) 100%)',border:'1px solid rgba(133,194,190,.2)',borderRadius:12,padding:'14px 20px',marginBottom:20,display:'flex',justifyContent:'space-between',alignItems:'center' }}>
        <div>
          <div style={{ fontSize:10,fontFamily:'var(--mono)',color:'var(--text3)',textTransform:'uppercase',letterSpacing:1,marginBottom:4 }}>
            {tab==='cash' ? 'Master AR Account' : 'AR — Wholesale Control Account'}
          </div>
          <div style={{ display:'flex',alignItems:'center',gap:10 }}>
            <span style={{ fontFamily:'var(--mono)',fontSize:16,fontWeight:800,color:'var(--accent)',background:'var(--accent-dim)',padding:'3px 10px',borderRadius:6 }}>
              {tab==='cash' ? 'DAR502' : '1050-WHL'}
            </span>
            <span style={{ fontFamily:'var(--display)',fontSize:15,fontWeight:700 }}>
              {tab==='cash' ? 'Dar HQ Cash Sales' : 'Accounts Receivable — Wholesale'}
            </span>
          </div>
        </div>
        <div className="customer-account-metrics" style={{ display:'grid',gridTemplateColumns:`repeat(${tab==='wholesale'?4:3},1fr)`,gap:20,textAlign:'right' }}>
          {[
            { label:'Total Customers', val: customers.length },
            { label:'Total AR Balance', val: tzs(totalBalance), color: totalBalance>0?'var(--red)':'var(--green)' },
            tab==='wholesale'
              // Honest label (Joe, 28 Sep): this is the SUM OF CREDIT LIMITS,
              // the theoretical ceiling, not credit actually out with
              // customers — that is the AR Balance beside it. Many limits
              // are 1M defaults on wholesalers who pay cash, so this number
              // must never be read as exposure.
              ? { label:'Sum of Credit Limits', val: tzs(totalCredit), color:'var(--text3)' }
              : { label:'With Balance', val: customers.filter(c=>(c.balance||0)>0).length },
            ...(tab==='wholesale' ? [{
              // Exact past-due money from open-item entries; click filters
              // the list to only customers carrying it.
              label: overdueOnly ? 'Past Due · filtering' : 'Total Past Due',
              val: tzs(pastDue.total),
              color: pastDue.total > 0 ? 'var(--red)' : 'var(--green)',
              onClick: () => setOverdueOnly(o => !o),
              active: overdueOnly,
            }] : []),
          ].map((item,i) => (
            <div key={i}
              onClick={(item as any).onClick}
              title={(item as any).onClick ? 'Click to show only customers with past-due invoices' : undefined}
              style={(item as any).onClick ? { cursor:'pointer', padding:'4px 8px', margin:'-4px -8px', borderRadius:8, background:(item as any).active ? 'rgba(214,84,60,.12)' : 'transparent', border:(item as any).active ? '1px solid var(--red)' : '1px solid transparent' } : undefined}>
              <div style={{ fontSize:9,fontFamily:'var(--mono)',color:'var(--text3)',textTransform:'uppercase',marginBottom:4 }}>{item.label}</div>
              <div style={{ fontFamily:'var(--mono)',fontSize:15,fontWeight:700,color:(item as any).color||'var(--text)' }}>{item.val}</div>
            </div>
          ))}
        </div>
      </div>
    </>
  )

  return (
    <div className="page customer-directory">
      <div className="page-header customer-directory-heading">
        <div>
          <div className="page-title">Customers</div>
          {!isMobile && <div className="page-sub">AR · Retail contacts · Wholesale contacts · <span className="sync-dot"></span> Live</div>}
        </div>
        {isMobile ? (
          canAddContact && (
            <button type="button" className="btn btn-primary customer-add" aria-label={addContactLabel} onClick={openAdd}>
              <Ic n="plus" s={16} /> Add
            </button>
          )
        ) : (
          <div className="page-actions">
            <button className="btn btn-ghost btn-sm" onClick={refreshCustomers}><Ic n="refresh" /> Refresh</button>
            {canAddContact ? (
              <>
                {tab === 'wholesale' && canEditCustomers && (
                  <button className="btn btn-ghost btn-sm" onClick={() => { leaveList(); setView('classify') }}
                    title="Set business type, region and area for wholesale customers in one screen">
                    Classify{toClassify > 0 ? ` (${toClassify} to do)` : ''}
                  </button>
                )}
                <button className="btn btn-primary btn-sm" onClick={openAdd}><Ic n="plus" s={13} /> Add {tab === 'cash' ? 'Contact' : 'Wholesale Contact'}</button>
              </>
            ) : (
              <span style={{ fontSize: 11, color: 'var(--text3)', display: 'flex', alignItems: 'center', gap: 6 }}>
                Read-only · ask a manager to add wholesale customers
              </span>
            )}
          </div>
        )}
      </div>

      {pendingTotal > 0 && (
        <div className="card" style={{ marginBottom: 14, padding: '10px 14px', border: '1px solid #f59e0b66', background: '#f59e0b12', display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <svg width="18" height="18" fill="none" stroke="#f59e0b" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" viewBox="0 0 24 24" style={{ flexShrink: 0 }}>
            <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
          </svg>
          <div style={{ flex: 1, minWidth: 200, fontSize: 12.5 }}>
            <strong>{pendingTotal} wholesale customer{pendingTotal === 1 ? '' : 's'} waiting for {isApprover ? 'your approval' : 'approval'}.</strong>{' '}
            <span style={{ color: 'var(--text3)' }}>{isApprover ? 'Open each one to approve or reject.' : 'They cannot be used until the super admin approves them.'}</span>
          </div>
          <button className="btn btn-ghost btn-sm" onClick={() => { if (tab !== 'wholesale') setTab('wholesale'); setPendingOnly(p => tab !== 'wholesale' ? true : !p) }}>
            {pendingOnly && tab === 'wholesale' ? 'Show all customers' : (isApprover ? 'Review them' : 'Show them')}
          </button>
        </div>
      )}

      {!isMobile && accountSummary}
      {tab === 'wholesale' && !loading && customers.length > 0 && (
        <BusinessTypeSummary customers={customers.filter(c => c.is_active !== false && !c.is_hidden)} active={segFilter} onPick={setSegFilter} tzs={tzs} />
      )}

      {/* Tabs */}
      <div className="customer-type-tabs" style={{ display:'flex',gap:4,background:'var(--surface2)',border:'1px solid var(--border)',borderRadius:'var(--r)',padding:4,marginBottom:20,width:'fit-content' }}>
        {[{ id:'cash',label:'Retail Contacts (DAR502)' },{ id:'wholesale',label:'Wholesale Contacts' }].map(t => (
          <button type="button" key={t.id} aria-pressed={tab === t.id} onClick={() => { setTab(t.id as any); setSegFilter('all'); setSearch(''); setStageFilter('all'); setShowPausedOnly(false); setShowHidden(false) }}
            style={{ padding:'8px 20px',fontSize:12,fontWeight:600,background:tab===t.id?'var(--accent)':'transparent',color:tab===t.id?'#fff':'var(--text3)',border:'none',cursor:'pointer',borderRadius:'var(--r)',transition:'all .15s' }}>
            {isMobile ? (t.id === 'cash' ? 'Retail' : 'Wholesale') : t.label}
          </button>
        ))}
      </div>

      {/* Filters */}
      <div className="customer-filter-bar" style={{ display:'flex',gap:10,marginBottom:16,alignItems:'center',flexWrap:'wrap' }}>
        <input className="form-input customer-search" aria-label="Search customers" style={{ width:220,padding:'7px 10px',fontSize:12 }}
          placeholder={isMobile ? 'Search customers' : tab === 'cash' ? 'Search name, WA, or CONT…' : 'Search name, WHL/DEB number…'}
          value={search} onChange={e => { setSearch(e.target.value); setExpandedCustomerKey(null) }} />
        {isMobile && (
          <button type="button" className="btn btn-ghost customer-options-toggle" ref={customerOptionsButton}
            aria-expanded={mobileOptionsOpen} aria-controls={customerOptionsId}
            onClick={() => setMobileOptionsOpen(open => !open)}>
            Options
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m6 9 6 6 6-6" /></svg>
          </button>
        )}
        <div className="customer-options" id={customerOptionsId} hidden={isMobile && !mobileOptionsOpen}>
          {tab === 'wholesale' ? (
            <>
              <select className="form-input" aria-label="Business type" style={{ fontSize:12,padding:'7px 10px',width:170 }} value={segFilter} onChange={e => setSegFilter(e.target.value)}>
                <option value="all">All Business Types</option>
                {BUSINESS_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                <option value="none">Not set yet</option>
              </select>
              <select className="form-input" aria-label="Region" style={{ fontSize:12,padding:'7px 10px',width:160 }} value={regionFilter} onChange={e => setRegionFilter(e.target.value)}>
                <option value="all">All Regions</option>
                {REGIONS.filter(r => customers.some(c => c.region === r)).map(r => <option key={r} value={r}>{r}</option>)}
                <option value="none">Not set yet</option>
              </select>
            </>
          ) : (
            <select className="form-input" aria-label="Segment" style={{ fontSize:12,padding:'7px 10px',width:150 }} value={segFilter} onChange={e => setSegFilter(e.target.value)}>
              <option value="all">All Segments</option>
              {SEGMENTS.cash.map(s => <option key={s} value={s.toLowerCase()}>{s}</option>)}
            </select>
          )}
          {tab==='wholesale' && (
            <>
              <select className="form-input" style={{ fontSize:12,padding:'7px 10px',width:170 }} value={spFilter} onChange={e => setSpFilter(e.target.value)}
                title="Filter by assigned salesperson">
                <option value="all">All Salespeople</option>
                <option value="none">Unassigned</option>
                {salespeople.map(s => <option key={s.id} value={s.id}>{spLabel(s)}</option>)}
              </select>
              <label style={{ display:'flex',alignItems:'center',gap:6,fontSize:11,color:'var(--text3)',cursor:'pointer' }}
                title="Hidden contacts are excluded from pickers but still appear in reports and statements">
                <input type="checkbox" checked={showHidden} onChange={e => setShowHidden(e.target.checked)} />
                Show hidden
              </label>
            </>
          )}
          <div className="customer-exports" style={{ marginLeft:'auto', display:'flex', gap:8 }}>
            <button className="btn btn-ghost btn-sm" style={{ fontSize:11 }} onClick={exportExcel}
              title="Download the current filtered list as an Excel file">⬇ Excel</button>
            <button className="btn btn-ghost btn-sm" style={{ fontSize:11 }} onClick={exportPdf}
              title="Open a print view of the current filtered list — use Save as PDF">⬇ PDF</button>
          </div>
          {tab==='cash' && (
            <>
              <select
                className="form-input"
                style={{ fontSize:12,padding:'7px 10px',width:170 }}
                value={stageFilter}
                onChange={e => setStageFilter(e.target.value as typeof stageFilter)}
                title="Filter by life stage"
              >
                <option value="all">All Life Stages</option>
                <option value="unclassified">⚠️ Unclassified</option>
                <option value="ttc">TTC</option>
                <option value="pregnancy">Pregnancy</option>
                <option value="postpartum">Postpartum</option>
                <option value="parenting">Parenting</option>
              </select>
              {/* Classification queue shortcut */}
              <button
                type="button"
                onClick={() => { setStageFilter('unclassified'); setSearch(''); setSegFilter('all'); setShowPausedOnly(false) }}
                title="Jump to all cash customers without a classified life stage"
                style={{ background:stageFilter==='unclassified'?'var(--accent)':'var(--surface2)',color:stageFilter==='unclassified'?'#fff':'var(--text3)',border:'1px solid var(--border)',borderRadius:'var(--r)',padding:'7px 12px',fontSize:11,fontWeight:600,cursor:'pointer' }}
              >
                Classification Queue
              </button>
              {/* Paused profiles filter — sensitive exits */}
              <label style={{ display:'flex',alignItems:'center',gap:6,fontSize:11,color:'var(--text3)',cursor:'pointer' }}>
                <input type="checkbox" checked={showPausedOnly} onChange={e => setShowPausedOnly(e.target.checked)} />
                Paused profiles only
              </label>
            </>
          )}
          {isMobile && (
            <>
              <select className="form-input customer-sort" aria-label="Sort customers" value={mobileSortValue}
                onChange={event => {
                  const choice = mobileSortOptions.find(option => `${option.key}:${option.direction}` === event.target.value)
                  if (choice) setSortSpecs([{ key: choice.key, direction: choice.direction }])
                }}>
                {!mobileSortValue && <option value="" disabled>Sort customers</option>}
                {mobileSortOptions.map(option => (
                  <option key={`${option.key}:${option.direction}`} value={`${option.key}:${option.direction}`}>{option.label}</option>
                ))}
              </select>
              <button type="button" className="btn btn-ghost customer-option-action" onClick={refreshCustomers}>
                <Ic n="refresh" /> Refresh
              </button>
              {tab === 'cash' && !selectingOnMobile && (
                <button type="button" className="btn btn-ghost customer-option-action"
                  onClick={() => {
                    setSelectingOnMobile(true)
                    setMobileOptionsOpen(false)
                    customerOptionsButton.current?.focus()
                  }}>
                  Select contacts
                </button>
              )}
              <MobileDisclosure label={onNav ? 'Account & shortcuts' : 'Account summary'} className="customer-account-options">
                {accountSummary}
              </MobileDisclosure>
            </>
          )}
          <div className="customer-result-count" style={{ fontFamily:'var(--mono)',fontSize:11,color:'var(--text3)',marginLeft:'auto' }}>{filtered.length} of {customers.length} shown</div>
        </div>
      </div>

      {/* Customer table */}
      {loading ? (
        <div className="card" style={{ textAlign:'center',padding:'40px 0',color:'var(--text3)' }}>Loading…</div>
      ) : (
        <div className={isMobile && filtered.length ? 'customer-directory-results' : 'card'}>
          {filtered.length === 0 ? (
            <div style={{ textAlign:'center',padding:'40px 0',color:'var(--text3)' }}>
              No {tab==='cash'?'cash contacts':'wholesale contacts'} found. Click + to add one.
            </div>
          ) : (
            <div className={isMobile ? 'customer-mobile-results' : 'table-wrap customer-desktop-results'}>
              {/* Bulk action bar — only renders when at least one customer is selected */}
              {tab === 'cash' && selectedIds.size > 0 && (
                <div className="customer-bulk-actions" style={{
                  background: 'var(--accent)', color: '#000',
                  padding: '10px 16px', display: 'flex', alignItems: 'center', gap: 12,
                  fontSize: 12, fontWeight: 700, marginBottom: 8, borderRadius: 8,
                }}>
                  <span>{selectedIds.size} customer{selectedIds.size === 1 ? '' : 's'} selected</span>
                  <button
                    onClick={() => setBulkActionOpen('log')}
                    style={{
                      background: '#000', color: 'var(--accent)', border: 'none',
                      borderRadius: 6, padding: '6px 12px', fontSize: 11, fontWeight: 700, cursor: 'pointer',
                    }}
                  >📋 Log template as sent</button>
                  <button
                    onClick={() => setSelectedIds(new Set())}
                    style={{
                      background: 'transparent', color: '#000', border: '1px solid #000',
                      borderRadius: 6, padding: '6px 12px', fontSize: 11, fontWeight: 700, cursor: 'pointer',
                    }}
                  >Clear selection</button>
                </div>
              )}
              {isMobile ? (
                <>
                  {tab === 'cash' && selectingOnMobile && (
                    <div className="customer-selection-tools">
                      <label className="customer-select-all">
                        <input type="checkbox" checked={allVisibleSelected}
                          onChange={() => toggleAllVisible(sorted.map(c => c.id).filter(Boolean))} />
                        Select all results
                      </label>
                      <button type="button" className="btn btn-ghost" onClick={() => setSelectingOnMobile(false)}>Done</button>
                    </div>
                  )}
                  <ul className="customer-cards">
                    {visible.map((c, index) => {
                      const wholesale = tab === 'wholesale'
                      const name = (wholesale ? c.company || c.name : c.name) || 'Unnamed customer'
                      const contact = wholesale ? c.contact_person : c.company
                      const balance = c.balance || 0
                      const rowKey = c.id || `${tab}-${index}`
                      const expanded = expandedCustomerKey === rowKey
                      const detailsId = `${customerOptionsId}-customer-${rowKey}`
                      return (
                        <li className="customer-list-card" key={rowKey}>
                          <div className="customer-card-heading">
                            {!wholesale && selectingOnMobile && (
                              <input type="checkbox" aria-label={`Select ${name}`} checked={!!c.id && selectedIds.has(c.id)}
                                onChange={() => c.id && toggleSelected(c.id)} />
                            )}
                            <button type="button" className="customer-card-name" aria-expanded={expanded}
                              aria-controls={detailsId} onClick={() => setExpandedCustomerKey(expanded ? null : rowKey)}>
                              <span>
                                <span className="customer-name-text">{name}</span>
                                {c.customer_number && <span className="customer-card-number">{c.customer_number}</span>}
                              </span>
                              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m6 9 6 6 6-6" /></svg>
                            </button>
                          </div>
                          <div id={detailsId} className="customer-card-details" hidden={!expanded}>
                            {expanded && (
                              <>
                                <dl className="customer-card-facts">
                                  <div>
                                    <dt>Balance</dt>
                                    <dd className={balance > 0 ? 'customer-balance-due' : balance < 0 ? 'customer-balance-credit' : undefined}>
                                      {balance < 0 ? `${tzs(Math.abs(balance))} CR` : tzs(balance)}
                                    </dd>
                                  </div>
                                  <div>
                                    <dt>{wholesale ? 'Payment terms' : 'Last purchase'}</dt>
                                    <dd>{wholesale ? creditPeriodLabel(c) : c.last_purchase_date || '—'}</dd>
                                  </div>
                                </dl>
                                <div className="customer-card-actions">
                                  <button type="button" className="btn btn-ghost" onClick={() => openLedger(c)}>
                                    <Ic n={wholesale ? 'ledger' : 'user'} /> {wholesale ? 'Ledger' : 'Profile'}
                                  </button>
                                  {c.whatsapp && (c as any).approval_status !== 'pending' && (
                                    <button type="button" className="btn btn-ghost customer-whatsapp" onClick={() => setWaCustomer(c)}>
                                      <Ic n="wa" s={14} /> WhatsApp
                                    </button>
                                  )}
                                  {canEditFor(c) && (
                                    <button type="button" className="btn btn-ghost" onClick={() => openEdit(c)}>
                                      <Ic n="edit" s={14} /> Edit
                                    </button>
                                  )}
                                  <details className="customer-card-more">
                                    <summary aria-label={`More details and actions for ${name}`}>More</summary>
                                    <div className="customer-card-more-content">
                                      <dl className="customer-card-facts">
                                        {contact && contact !== name && <div><dt>{wholesale ? 'Contact person' : 'Company'}</dt><dd>{contact}</dd></div>}
                                        {(c as any).approval_status === 'pending' && wholesale && <div><dt>Status</dt><dd style={{ color: '#f59e0b', fontWeight: 700 }}>Pending approval</dd></div>}
                                        {c.is_hidden && wholesale && <div><dt>Status</dt><dd>Hidden</dd></div>}
                                        {c.stage_paused && !wholesale && <div><dt>Status</dt><dd>Paused</dd></div>}
                                        {wholesale
                                          ? <><div><dt>Business type</dt><dd>{businessTypeLabel(c.business_type) || 'Not set'}</dd></div>{c.region && <div><dt>Region</dt><dd>{c.area ? `${c.area}, ${c.region}` : c.region}</dd></div>}</>
                                          : c.segment && <div><dt>Segment</dt><dd>{c.segment}</dd></div>}
                                        {wholesale ? (
                                          <>
                                            <div><dt>Credit limit</dt><dd>{c.credit_limit > 0 ? tzs(c.credit_limit) : 'Unlimited'}</dd></div>
                                            <div><dt>Last purchase</dt><dd>{c.last_purchase_date || '—'}</dd></div>
                                          </>
                                        ) : (
                                          <>
                                            <div><dt>Life stage</dt><dd>{c.life_stage ? LIFE_STAGE_LABELS[c.life_stage] : 'Unclassified'}</dd></div>
                                            <div><dt>Crown points</dt><dd>{(c.crown_points || 0).toLocaleString()}</dd></div>
                                          </>
                                        )}
                                        {c.whatsapp && <div><dt>WhatsApp number</dt><dd>{c.whatsapp}</dd></div>}
                                      </dl>
                                      {wholesale && (canEditCustomers || canDeleteCustomers) && (
                                        <div className="customer-card-management">
                                          {canEditCustomers && <button type="button" className="btn btn-ghost" onClick={() => toggleHidden(c)}>
                                            {c.is_hidden ? 'Restore to pickers' : 'Hide from pickers'}
                                          </button>}
                                          {canDeleteCustomers && <button type="button" className="btn btn-ghost customer-balance-due" onClick={() => deleteCustomer(c)}>
                                            Delete
                                          </button>}
                                        </div>
                                      )}
                                    </div>
                                  </details>
                                </div>
                              </>
                            )}
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </>
              ) : (
              <table>
                <thead>
                  <tr>
                    {tab === 'cash' && (
                      <th style={{ width: 30 }}>
                        <input
                          type="checkbox"
                          checked={allVisibleSelected}
                          onChange={() => toggleAllVisible(sorted.map(c => c.id).filter(Boolean) as string[])}
                          onClick={e => e.stopPropagation()}
                          title="Select all visible"
                        />
                      </th>
                    )}
                    <SortableTh label="Number" sortKey="customer_number" onHeaderClick={onHeaderClick} getSortIndex={getSortIndex} getSortDir={getSortDir} />
                    <SortableTh label={tab==='cash'?'Contact Name':'Customer / Company'} sortKey={tab==='cash'?'name':'company'} onHeaderClick={onHeaderClick} getSortIndex={getSortIndex} getSortDir={getSortDir} />
                    {tab==='cash' && <SortableTh label="Life Stage" sortKey="life_stage" onHeaderClick={onHeaderClick} getSortIndex={getSortIndex} getSortDir={getSortDir} />}
                    <SortableTh label={tab === 'wholesale' ? 'Business Type' : 'Segment'} sortKey="segment" onHeaderClick={onHeaderClick} getSortIndex={getSortIndex} getSortDir={getSortDir} />
                    {tab==='cash'
                      ? <SortableTh label="WhatsApp" sortKey="whatsapp" onHeaderClick={onHeaderClick} getSortIndex={getSortIndex} getSortDir={getSortDir} />
                      : <SortableTh label="Credit Period" sortKey="payment_terms" onHeaderClick={onHeaderClick} getSortIndex={getSortIndex} getSortDir={getSortDir} />}
                    {tab==='wholesale' && <SortableTh label="Credit Limit" sortKey="credit_limit" align="right" onHeaderClick={onHeaderClick} getSortIndex={getSortIndex} getSortDir={getSortDir} />}
                    <SortableTh label="Balance" sortKey="balance" align="right" onHeaderClick={onHeaderClick} getSortIndex={getSortIndex} getSortDir={getSortDir} />
                    <SortableTh label="Last Purchase" sortKey="last_purchase" onHeaderClick={onHeaderClick} getSortIndex={getSortIndex} getSortDir={getSortDir} />
                    {tab==='cash' && <SortableTh label="Crown Pts" sortKey="crown_points" align="right" onHeaderClick={onHeaderClick} getSortIndex={getSortIndex} getSortDir={getSortDir} />}
                    <th style={{ width:80 }}></th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((c, i) => (
                    <tr key={c.id ?? i} style={{ cursor:'pointer' }}
                      onClick={() => openLedger(c)}
                      onMouseEnter={e => (e.currentTarget.style.background='var(--surface2)')}
                      onMouseLeave={e => (e.currentTarget.style.background='transparent')}>
                      {tab === 'cash' && (
                        <td onClick={e => e.stopPropagation()} style={{ width: 30 }}>
                          <input
                            type="checkbox"
                            checked={!!c.id && selectedIds.has(c.id)}
                            onChange={() => c.id && toggleSelected(c.id)}
                          />
                        </td>
                      )}
                      <td className="td-mono" style={{ fontSize:11,fontWeight:700,color:'var(--accent)' }}>{c.customer_number||'—'}</td>
                      <td>
                        <div style={{ fontWeight:600,fontSize:13,display:'flex',alignItems:'center',gap:6 }}>
                          {tab==='wholesale' ? (c.company || c.name) : c.name}
                          {tab==='cash' && c.stage_paused && (
                            <span title="Profile paused — sensitive exit" style={{ fontSize:9,padding:'1px 5px',borderRadius:3,background:'rgba(255,71,87,.12)',color:'var(--red)',fontWeight:700 }}>PAUSED</span>
                          )}
                          {tab==='wholesale' && (c as any).approval_status === 'pending' && (
                            <span title="Waiting for the super admin's approval. Cannot be invoiced or sold to yet." style={{ fontSize:9,padding:'1px 5px',borderRadius:3,background:'rgba(245,158,11,.14)',color:'#f59e0b',fontWeight:700,whiteSpace:'nowrap' }}>PENDING APPROVAL</span>
                          )}
                          {tab==='wholesale' && c.is_hidden && (
                            <span title="Hidden from pickers — still appears in reports" style={{ fontSize:9,padding:'1px 5px',borderRadius:3,background:'rgba(255,211,42,.12)',color:'var(--yellow,#f59e0b)',fontWeight:700 }}>HIDDEN</span>
                          )}
                        </div>
                        {tab==='wholesale' ? <div style={{ fontSize:10,color:'var(--text3)' }}>{(c as any).contact_person || c.company || '—'}</div> : c.company && <div style={{ fontSize:10,color:'var(--text3)' }}>{c.company}</div>}
                      </td>
                      {tab==='cash' && (
                        <td>
                          <LifeStagePill stage={c.life_stage ?? null} />
                        </td>
                      )}
                      <td>
                        {tab === 'wholesale' ? (
                          <>
                            {c.business_type
                              ? <span className="pill pill-gray" style={{ fontSize:9,whiteSpace:'nowrap' }}>{businessTypeLabel(c.business_type)}</span>
                              : <span style={{ fontSize:9,padding:'1px 5px',borderRadius:3,background:'rgba(245,158,11,.14)',color:'#f59e0b',fontWeight:700,whiteSpace:'nowrap' }}>NOT SET</span>}
                            {c.region && <div style={{ fontSize:10,color:'var(--text3)',marginTop:2,whiteSpace:'nowrap' }}>{c.area || c.region}</div>}
                          </>
                        ) : <span className="pill pill-gray" style={{ fontSize:9,textTransform:'capitalize' }}>{c.segment}</span>}
                      </td>
                      {tab==='cash'
                        ? <td className="td-mono" style={{ fontSize:11,color:'#25D366' }}>{c.whatsapp||'—'}</td>
                        : <td style={{ fontSize:12,color:'var(--text)',whiteSpace:'nowrap' }} title={`Payment terms: ${c.payment_terms||'COD'}`}>{creditPeriodLabel(c)}</td>
                      }
                      {tab==='wholesale' && (
                        <td className="td-right td-mono" style={{ fontSize:11 }}>{c.credit_limit>0?tzs(c.credit_limit):'Unlimited'}</td>
                      )}
                      <td className="td-right td-mono" style={{ fontWeight:700,color:(c.balance||0)>0?'var(--red)':(c.balance||0)<0?'var(--green)':'var(--text3)',fontSize:12 }}>
                        {(c.balance||0)>0 ? tzs(c.balance) : (c.balance||0)<0 ? `${tzs(Math.abs(c.balance))} CR` : '—'}
                      </td>
                      <td style={{ fontSize:11,color:'var(--text3)' }}>{c.last_purchase_date||'—'}</td>
                      {tab==='cash' && <td className="td-right td-mono" style={{ fontSize:11,color:'var(--yellow)' }}>{(c.crown_points||0).toLocaleString()}</td>}
                      <td onClick={e => e.stopPropagation()}>
                        <div style={{ display: 'flex', gap: 6 }}>
                          {c.whatsapp && (c as any).approval_status !== 'pending' && (
                            <button
                              onClick={() => setWaCustomer(c)}
                              title="Send via WhatsApp"
                              style={{
                                background: '#25D36622', border: '1px solid #25D366',
                                borderRadius: 6, padding: '4px 8px', cursor: 'pointer',
                                fontSize: 11, color: '#25D366', fontWeight: 700,
                              }}
                            >📱 WA</button>
                          )}
                          {canEditFor(c) && (
                            <button onClick={() => openEdit(c)} style={{ background:'var(--surface2)',border:'1px solid var(--border)',borderRadius:6,padding:'4px 8px',cursor:'pointer',fontSize:11,color:'var(--text3)',display:'flex',alignItems:'center',gap:4 }}>
                              <Ic n="edit" s={11} /> Edit
                            </button>
                          )}
                          {/* Hide / Restore — wholesale only, managers only */}
                          {tab === 'wholesale' && canEditCustomers && (
                            <button onClick={() => toggleHidden(c)}
                              title={c.is_hidden ? 'Restore to pickers' : 'Hide from pickers (keep in reports)'}
                              style={{ background:c.is_hidden?'rgba(255,211,42,.12)':'var(--surface2)', border:`1px solid ${c.is_hidden?'var(--yellow,#f59e0b)':'var(--border)'}`, borderRadius:6, padding:'4px 8px', cursor:'pointer', fontSize:11, color:c.is_hidden?'var(--yellow,#f59e0b)':'var(--text3)', fontWeight:600 }}>
                              {c.is_hidden ? 'Show' : 'Hide'}
                            </button>
                          )}
                          {/* Delete — wholesale only, managers only, and only if no history */}
                          {tab === 'wholesale' && canDeleteCustomers && (
                            <button onClick={() => deleteCustomer(c)}
                              title="Delete permanently (only allowed if no balance and no ledger history)"
                              style={{ background:'rgba(255,71,87,.08)', border:'1px solid rgba(255,71,87,.3)', borderRadius:6, padding:'4px 8px', cursor:'pointer', fontSize:11, color:'var(--red)', fontWeight:600 }}>
                              Delete
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              )}
              {hiddenCount > 0 && (
                <div ref={sentinelRef} className="customer-load-more">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setWindowSize(size => size + WINDOW_STEP)}>
                    Show more
                  </button>
                  <span>{visible.length} of {sorted.length} shown</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Bulk log-as-sent modal */}
      {bulkActionOpen === 'log' && (
        <div
          onClick={() => !bulkSaving && setBulkActionOpen(null)}
          style={{
            position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)',
            display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000,
          }}
        >
          <div
            onClick={e => e.stopPropagation()}
            style={{
              background: 'var(--card)', border: '1px solid var(--border)',
              borderRadius: 12, padding: 24, width: 520, maxHeight: '90vh', overflowY: 'auto',
            }}
          >
            <div style={{ fontWeight: 800, fontSize: 18, marginBottom: 4 }}>
              Log template as sent
            </div>
            <div style={{ fontSize: 11, color: 'var(--text3)', marginBottom: 16, lineHeight: 1.5 }}>
              Backfill: mark this template as already sent to {selectedIds.size} customer{selectedIds.size === 1 ? '' : 's'} via WhatsApp directly (outside our app). Optionally advance their relationship stage.
            </div>

            <div style={{ marginBottom: 14 }}>
              <label style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: 1, display: 'block', marginBottom: 4 }}>Template</label>
              <select
                value={bulkSelectedTemplateId}
                onChange={e => {
                  setBulkSelectedTemplateId(e.target.value)
                  // Smart default: if template category implies next stage, propose it
                  const t = bulkTemplates.find(x => x.id === e.target.value)
                  if (t) {
                    if (t.category === 'onboarding') setBulkAdvanceStage('onboarding')
                    else if (t.category === 'check_in') setBulkAdvanceStage('check_in')
                    else if (t.category === 'win_back') setBulkAdvanceStage('re_engagement')
                    else if (t.category === 'referral') setBulkAdvanceStage('malkia_ambassador')
                    else setBulkAdvanceStage('')
                  }
                }}
                style={{ width: '100%', background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px', fontSize: 13, fontFamily: 'var(--mono)' }}
              >
                <option value="">— pick a template —</option>
                {bulkTemplates.map(t => (
                  <option key={t.id} value={t.id}>[{t.category}] {t.name}</option>
                ))}
              </select>
            </div>

            <div style={{ marginBottom: 18 }}>
              <label style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: 1, display: 'block', marginBottom: 4 }}>Advance relationship stage (optional)</label>
              <select
                value={bulkAdvanceStage}
                onChange={e => setBulkAdvanceStage(e.target.value)}
                style={{ width: '100%', background: 'var(--surface)', color: 'var(--text)', border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px', fontSize: 13, fontFamily: 'var(--mono)' }}
              >
                <option value="">— no stage change —</option>
                <option value="inquiry">Inquiry</option>
                <option value="onboarding">Onboarding</option>
                <option value="check_in">Check-in</option>
                <option value="crown">Crown</option>
                <option value="malkia_ambassador">Malkia Ambassador</option>
                <option value="re_engagement">Re-engagement</option>
              </select>
              <div style={{ fontSize: 10, color: 'var(--text3)', marginTop: 4 }}>
                Pre-filled based on template category. Will update all {selectedIds.size} selected customer{selectedIds.size === 1 ? '' : 's'}.
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button
                onClick={() => setBulkActionOpen(null)}
                disabled={bulkSaving}
                style={{ padding: '8px 14px', fontSize: 12, fontWeight: 700, background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text)', cursor: 'pointer' }}
              >Cancel</button>
              <button
                onClick={submitBulkLog}
                disabled={bulkSaving || !bulkSelectedTemplateId}
                style={{
                  padding: '8px 14px', fontSize: 12, fontWeight: 700,
                  background: 'var(--accent)', border: 'none',
                  borderRadius: 6, color: '#000', cursor: bulkSelectedTemplateId ? 'pointer' : 'not-allowed',
                  opacity: bulkSaving || !bulkSelectedTemplateId ? 0.5 : 1,
                }}
              >{bulkSaving ? 'Logging…' : `Log for ${selectedIds.size} customer${selectedIds.size === 1 ? '' : 's'}`}</button>
            </div>
          </div>
        </div>
      )}

      {waDialog}
      {toast && <Toast message={toast} type={toastType} onClose={() => setToast('')} />}
    </div>
  )
}

// ─── Sortable table header ──────────────────────────────────────────────
// Click → sort by this column. Shift-click → add to multi-column sort.
// Shows a small arrow + priority badge (1, 2, 3) when active.
function SortableTh({
  label, sortKey, align, onHeaderClick, getSortIndex, getSortDir,
}: {
  label: string
  sortKey: string
  align?: 'right'
  onHeaderClick: (key: string, e?: { shiftKey?: boolean }) => void
  getSortIndex: (key: string) => number | null
  getSortDir: (key: string) => 'asc' | 'desc' | null
}) {
  const idx = getSortIndex(sortKey)
  const dir = getSortDir(sortKey)
  const active = idx !== null
  const arrow = dir === 'asc' ? '↑' : dir === 'desc' ? '↓' : ''
  return (
    <th
      className={align === 'right' ? 'td-right' : undefined}
      style={{ cursor: 'pointer', userSelect: 'none' }}
      onClick={(e) => onHeaderClick(sortKey, { shiftKey: e.shiftKey })}
      title="Click to sort. Shift+click for multi-column sort."
    >
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        {label}
        {active && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2, color: 'var(--accent)' }}>
            <span style={{ fontSize: 10 }}>{arrow}</span>
            <span style={{ fontSize: 8, fontFamily: 'var(--mono)', background: 'var(--accent-dim)', padding: '0 4px', borderRadius: 3 }}>{idx}</span>
          </span>
        )}
      </span>
    </th>
  )
}

// ─── Life stage pill ────────────────────────────────────────────────────
// Renders the 4-stage parent life_stage as a coloured pill.
// Unclassified shows a muted "Unclassified" warning pill so Brenda can spot it.
function LifeStagePill({ stage }: { stage: LifeStage | null }) {
  if (!stage) {
    return (
      <span style={{
        display: 'inline-block', fontSize: 9, padding: '2px 7px', borderRadius: 4,
        background: 'rgba(107,114,128,.15)', color: 'var(--text3)', fontWeight: 600,
        fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: 0.4,
      }} title="Not yet classified">
        Unclassified
      </span>
    )
  }
  const palette: Record<LifeStage, { bg: string; color: string }> = {
    ttc:        { bg: 'rgba(167,139,250,.18)', color: '#a78bfa' },
    pregnancy:  { bg: 'rgba(245,158,11,.18)',  color: '#f59e0b' },
    postpartum: { bg: 'rgba(236,72,153,.18)',  color: '#ec4899' },
    parenting:  { bg: 'rgba(6,182,212,.18)',   color: '#06b6d4' },
  }
  const p = palette[stage]
  return (
    <span style={{
      display: 'inline-block', fontSize: 9, padding: '2px 7px', borderRadius: 4,
      background: p.bg, color: p.color, fontWeight: 700,
      fontFamily: 'var(--mono)', textTransform: 'uppercase', letterSpacing: 0.4,
    }}>
      {LIFE_STAGE_LABELS[stage]}
    </span>
  )
}
