import { useState, useEffect, useCallback, useRef } from 'react'
import { supabase } from '../../lib/supabase'
import VoucherPage from '../../components/VoucherPage'
import { FG } from '../../components/FormHelpers'
import Toast from '../../components/Toast'
import { nextRef, insertJournalWithRetry } from '../../lib/refs'
import { today, getPostedBy } from '../../lib/utils'
import { validatePostingDate } from '../../lib/dateValidation'
import { useAuth } from '../../lib/useAuth'
import { checkReference, learnRefShape, recordRefGuardOverride, findSameAmountReceipt, sameAmountMessage, recordSameAmountPosted, type SameAmountReceipt } from '../../lib/refGuard'
import type { Page } from '../../lib/types'
import {
  CustomerPaymentFlow,
  type Debtor, type OpenInvoice,
} from '../../components/CustomerPaymentFlow'
import CustomerReceiptBatchInner from './CustomerReceiptBatchInner'

interface Props {
  // Receipt voucher unified page. Previously had a `variant` prop that
  // toggled between 'cash' and 'bank' defaults; that variant was
  // structurally redundant (same business logic, only the default
  // deposit account differed) and confused users with two hub entries
  // for one feature. Removed; old bank-receipt routes still resolve here.
  onNav: (p: Page) => void
  // From the Receipt button on the customer page. Carries the customer ONLY.
  // It used to carry the outstanding balance too, which was written straight
  // into the Amount field. That made "pay the whole balance" the default
  // action a clerk had to actively undo, so a partial payment posted as a
  // full settlement whenever someone tabbed past the field. The customer's
  // balance and open invoices are still shown by <CustomerPaymentFlow>, so
  // the clerk has the context without the figure being pre-typed for them.
  prefill?: { customerId?: string }
}
interface DBAccount { id: string; code: string; name: string; category: string }

type ReceiptType = 'customer' | 'batch' | 'other'

const PAYMENT_METHODS_CASH = [
  { value: 'cash',    label: 'Cash' },
  { value: 'mpesa',   label: 'M-Pesa' },
  { value: 'mixx',    label: 'Mixx by Yas' },
  { value: 'airtel',  label: 'Airtel Money' },
  { value: 'pos',     label: 'POS Card (small)' },
]
const PAYMENT_METHODS_BANK = [
  { value: 'rtgs',    label: 'RTGS / Bank Transfer' },
  { value: 'cheque',  label: 'Cheque' },
  { value: 'deposit', label: 'Cash Deposit at Bank' },
  { value: 'pos',     label: 'POS Settlement' },
  { value: 'swift',   label: 'SWIFT (International)' },
]

// Derive the payment method from a Cash & Bank account code/name.
// 1010, 1011, 1040 → cash · 1020, 1021 → mpesa · 103x, 102x bank → rtgs · etc.
// Derive the payment method label from a Cash & Bank account.
// Name-first detection — a Tanzanian Chart of Accounts can put banks in
// 102x or 103x with no fixed rule, so the account NAME is more reliable
// than the code prefix. See matching helper in CustomerReceiptBatchInner.tsx.
const deriveMethod = (code: string, name: string): string => {
  const n = (name || '').toLowerCase()
  const c = (code || '').trim()

  if (n.includes('mpesa') || n.includes('m-pesa')) return 'mpesa'
  if (n.includes('mixx') || n.includes('tigo'))    return 'mixx'
  if (n.includes('airtel'))                        return 'airtel'
  if (n.includes('halopesa') || n.includes('halo pesa')) return 'mpesa'
  const banks = ['nmb', 'crdb', 'nbc', 'stanbic', 'absa', 'dtb', 'exim', 'access', 'i&m', 'kcb', 'azania', 'amana', 'equity', 'tcb', 'mkombozi', 'tib', 'twiga', 'ecobank', 'bank']
  if (banks.some(b => n.includes(b))) return 'rtgs'
  if (n.includes('cash') || n.includes('till') || n.includes('petty')) return 'cash'

  if (c.startsWith('101') || c === '1040') return 'cash'
  if (c.startsWith('103')) return 'rtgs'
  return 'cash'
}
const methodLabel = (m: string): string => {
  const all = [...PAYMENT_METHODS_CASH, ...PAYMENT_METHODS_BANK]
  return all.find(x => x.value === m)?.label || m
}

// ─── Payment reference rules ───────────────────────────────────────────────
// Cash in hand is the one method with no external reference to quote: the
// payer has no code to read back to you. Every other method (mobile money,
// bank transfer, cheque, POS, bank deposit) generates a code on the payer's
// side, and that code is the only thing that lets Finance tie this voucher
// to a line on the bank or mobile money statement. So: mandatory for
// everything except cash, optional but still visible for cash (a till slip
// or envelope number is useful when it exists, junk data when forced).
//
// Mirrored in CustomerReceiptBatchInner.validateRow — if you change the rule
// here, change it there, or batch mode becomes the way to skip it.
export const isRefRequired = (method: string): boolean => method !== 'cash'

const refLabel = (m: string): string =>
  m === 'cheque'                          ? 'Cheque Number' :
  m === 'rtgs' || m === 'swift'           ? 'Reference / TT Number' :
  m === 'deposit'                         ? 'Bank Deposit Slip Number' :
  m === 'mpesa'                           ? 'M-Pesa Transaction ID' :
  m === 'mixx'                            ? 'Mixx Transaction ID' :
  m === 'airtel'                          ? 'Airtel Money Transaction ID' :
  m === 'pos'                             ? 'POS Approval Code' :
  m === 'cash'                            ? 'Reference' :
  'Transaction ID'

const refPlaceholder = (m: string): string =>
  m === 'cheque'                ? 'e.g. 000123' :
  m === 'rtgs' || m === 'swift' ? 'e.g. TT-REF-2026-01-01' :
  m === 'deposit'               ? 'e.g. slip 4471' :
  m === 'mpesa'                 ? 'e.g. QTA1BCD2EFG' :
  m === 'mixx'                  ? 'e.g. CI260715.1423.A12345' :
  m === 'airtel'                ? 'e.g. PP260715.1423.123456' :
  m === 'pos'                   ? 'e.g. 004471' :
  m === 'cash'                  ? 'Optional: slip or envelope number' :
  'Reference number'

export default function CashReceipt({ onNav: _onNav, prefill }: Props) {
  const { isSuperAdmin } = useAuth()
  const [toast, setToast] = useState('')
  const [toastType, setToastType] = useState<'success' | 'error'>('success')
  const [posting, setPosting] = useState(false)
  const [accounts, setAccounts] = useState<DBAccount[]>([])

  const [receiptType, setReceiptType] = useState<ReceiptType>('customer')

  const [form, setForm] = useState({
    date: today(),
    ref: '',
    amount: '',
    method: 'cash',
    transactionId: '',
    narration: '',
    depositAccountId: '',
    otherReceivedFrom: '',
    otherIncomeAccountId: '',
  })
  const set = <K extends keyof typeof form>(k: K, v: typeof form[K]) => setForm(f => ({ ...f, [k]: v }))

  const [paymentState, setPaymentState] = useState<{
    selectedCustomer: Debtor | null
    allocatedTotal: number
    unallocatedCredit: number
    allocations: OpenInvoice[]
  }>({ selectedCustomer: null, allocatedTotal: 0, unallocatedCredit: 0, allocations: [] })

  const handlePaymentChange = useCallback((s: typeof paymentState) => setPaymentState(s), [])

  // The customer is auto-selected by CustomerPaymentFlow via initialCustomerId.
  // Amount is deliberately NOT prefilled — see the note on Props.

  useEffect(() => { loadAccounts(); loadNextRef(); loadDateSettings() }, [])

  // The posting-date policy already exists in system_settings.inventory_settings
  // and validatePostingDate() enforces it — but only at Post time. The field
  // stayed editable until then, so a user could type a date, fill the whole
  // receipt, and only get told no at the last step. Read the same settings the
  // validator reads and lock the input up front, so the rule is visible rather
  // than a trap. Single source of truth: this never invents its own policy.
  const [invSettings, setInvSettings] = useState<any>(null)

  const loadDateSettings = async () => {
    const { data } = await supabase.from('system_settings')
      .select('value').eq('key', 'inventory_settings').single()
    if (data?.value) { try { setInvSettings(JSON.parse(data.value)) } catch { /* leave unlocked */ } }
  }

  // Mirrors validatePostingDate() exactly: locked when lock_posting_to_today is
  // on, unless backdate_super_admin_only grants this user the exception.
  const dateLocked = !!invSettings?.lock_posting_to_today
    && !(invSettings?.backdate_super_admin_only && isSuperAdmin())

  // A voucher screen left open overnight would otherwise post to yesterday
  // while showing a locked field the user never touched.
  useEffect(() => {
    if (dateLocked && form.date !== today()) setForm(f => ({ ...f, date: today() }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateLocked, form.date])

  const dmy = (iso: string) => {
    const [y, m, d] = (iso || '').split('-')
    return d ? `${d}/${m}/${y}` : iso
  }

  // One definition, used by both the batch header and the single-receipt form,
  // so the two can never drift apart.
  const dateField = dateLocked ? (
    <>
      <input className="form-input" value={dmy(form.date)} readOnly />
      <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 6, fontFamily: 'var(--mono)' }}>
        Locked to today · set in Inventory Settings
      </div>
    </>
  ) : (
    <input type="date" className="form-input" value={form.date} onChange={e => set('date', e.target.value)} />
  )

  const loadAccounts = async () => {
    const { data } = await supabase.from('accounts')
      .select('id, code, name, category').eq('is_active', true).order('code')
    if (data) {
      setAccounts(data)
      // Deliberately NO default deposit account. This used to preselect the
      // first Cash & Bank account (1001, falling back to any Cash & Bank),
      // which meant a receipt that was actually paid into NMB or M-Pesa would
      // post to Cash in Hand unless the user noticed and changed it. A wrong
      // debit here is silent: the receipt still posts, AR still clears, and
      // the error only surfaces later as a cash count or bank rec that will
      // not balance. The select already renders "— Select account —" and
      // canPost() already blocks on an empty depositAccountId, so leaving it
      // blank forces one conscious choice per receipt and costs one click.
      // Cash Payment already worked this way; this brings receipts in line.
    }
  }

  const loadNextRef = async () => {
    const ref = await nextRef('cash_receipt')
    setForm(f => ({ ...f, ref }))
  }

  const cashAccounts = accounts.filter(a => a.category === 'Cash & Bank')
  const arAccount = accounts.find(a => a.code === '1050')

  // Auto-update method whenever deposit account changes (single source of truth)
  useEffect(() => {
    if (!form.depositAccountId) return
    const acc = accounts.find(a => a.id === form.depositAccountId)
    if (acc) {
      const derived = deriveMethod(acc.code, acc.name)
      if (derived !== form.method) setForm(f => ({ ...f, method: derived }))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.depositAccountId, accounts])

  const showToast = (msg: string, type: 'success' | 'error' = 'success') => { setToast(msg); setToastType(type) }

  // Reset the form after a successful post. Keeps the user on the same page
  // with a clean slate — no page reload, no scroll jump, no lost toast.
  const receiptKey = useRef(crypto.randomUUID())
  // The form is cleared at once with the next number worked out from the one
  // just posted, so the cashier can carry on straight away. The real next
  // number is then confirmed with the server in the background (someone else
  // may have posted in between; the server also re-numbers at posting if so).
  const resetFormAfterPost = async (postedRef?: string) => {
    const m = (postedRef || '').match(/^(.*-)(\d+)$/)
    const guess = m ? m[1] + String(parseInt(m[2], 10) + 1).padStart(m[2].length, '0') : ''
    const newRef = guess || await nextRef('cash_receipt')
    if (guess) nextRef('cash_receipt').then(r => setForm(f => (f.ref === guess && r !== guess ? { ...f, ref: r } : f))).catch(() => {})
    receiptKey.current = crypto.randomUUID()
    setReceiptType('customer')
    setForm(f => ({
      ...f,
      ref: newRef,
      amount: '',
      transactionId: '',
      narration: '',
      otherReceivedFrom: '',
      otherIncomeAccountId: '',
      // Deposit account is cleared too, not carried over. Keeping the last
      // one is the same misposting risk as defaulting it: post an NMB receipt,
      // then bang out a cash one, and it silently goes to NMB. Date is kept
      // (same day, genuinely reused); method is reset to match a blank
      // account since it is derived from the account, not chosen directly.
      depositAccountId: '',
      method: 'cash',
    }))
    setPaymentState({ selectedCustomer: null, allocatedTotal: 0, unallocatedCredit: 0, allocations: [] })
  }

  // Batch mode posts through the embedded grid. The grid registers its
  // own postFn via onReady; we hold the ref and dispatch when our Post
  // button is clicked. The shared header fields (date, deposit, AR) feed
  // into the grid as props, so the grid uses identical accounting paths.
  const batchPostRef = useRef<null | (() => Promise<{ ok: number; fail: number }>)>(null)
  const [batchStatus, setBatchStatus] = useState<{ posting: boolean; pendingCount: number; postedCount: number }>({
    posting: false, pendingCount: 0, postedCount: 0,
  })

  // Wrapper: the button says "Posting…" from the moment it is pressed. Before,
  // it only changed after the date and reference checks had finished, so for a
  // second or two nothing seemed to happen (and a second press was possible).
  const post = async () => {
    if (posting) return
    setPosting(true)
    try { await runPost() } finally { setPosting(false) }
  }

  const runPost = async () => {
    // Date check is shared by all three modes. For a single receipt with a
    // bank or mobile reference, the reference check starts at the same moment
    // instead of waiting for the date check to come back.
    const earlyAmount = parseFloat(form.amount) || 0
    const wantsRefCheck = receiptType !== 'batch' && earlyAmount > 0 && !!form.depositAccountId
      && !!form.transactionId.trim() && form.method !== 'cash'
    const refCheckEarly = wantsRefCheck ? checkReference({
      depositAccountId: form.depositAccountId,
      paymentRef: form.transactionId.trim(),
      amount: earlyAmount, postingDate: form.date,
      customerId: receiptType === 'customer' ? paymentState.selectedCustomer?.id : null,
    }) : null
    const dateCheck = await validatePostingDate(form.date, isSuperAdmin())
    if (!dateCheck.allowed) { showToast(dateCheck.error || 'Date not allowed', 'error'); return }

    // Batch mode delegates to the grid component. The grid owns its own
    // per-row validation (each row needs a deposit account, customer,
    // and amount), so we only check the batch-level prerequisites here.
    if (receiptType === 'batch') {
      if (!arAccount) { showToast('Accounts Receivable (1050) not found — check Chart of Accounts', 'error'); return }
      if (!batchPostRef.current) { showToast('Batch grid not ready yet — try again in a second', 'error'); return }
      await batchPostRef.current()
      return
    }

    // Single-receipt modes (customer and other) share these checks.
    const amount = parseFloat(form.amount) || 0
    if (amount <= 0) { showToast('Enter a valid amount', 'error'); return }
    if (!form.depositAccountId) { showToast('Select a deposit account', 'error'); return }
    // Non-cash money must arrive with a reference we can reconcile against
    // the statement. Applies to both customer receipts and other income.
    if (isRefRequired(form.method) && !form.transactionId.trim()) {
      showToast(`${refLabel(form.method)} is required for ${methodLabel(form.method)} receipts`, 'error'); return
    }

    // ── Reference guard ──────────────────────────────────────────────
    // Exact duplicate: dead stop. Fraud signature (similar ref, near
    // amount, in window): deny, super-admin override with an audited
    // reason. Format mismatch / near-sequential: warn and let the
    // cashier decide. The DB trigger enforces all of this again at
    // insert, so this pre-check exists to explain, not to be the wall.
    let refGuardOverridden = false
    let overrideAudit: Record<string, string | undefined> | undefined
    if (form.transactionId.trim() && form.method !== 'cash') {
      const g = refCheckEarly ? await refCheckEarly : await checkReference({
        depositAccountId: form.depositAccountId,
        paymentRef: form.transactionId.trim(),
        amount, postingDate: form.date,
        customerId: receiptType === 'customer' ? paymentState.selectedCustomer?.id : null,
      })
      if (g.verdict === 'deny') {
        if (g.overridable && isSuperAdmin()) {
          const reason = window.prompt(`${g.reasons[0]}\n\nPost anyway? Type the override reason (this is audited), or Cancel to stop:`)
          if (!reason || !reason.trim()) { showToast(g.reasons[0], 'error'); return }
          overrideAudit = { reason: reason.trim(), matched_ref: g.match?.voucherRef, matched_payment_ref: g.match?.paymentRef }
          if (receiptType !== 'customer') await recordRefGuardOverride({
            voucherRef: form.ref, paymentRef: form.transactionId.trim(),
            depositAccountId: form.depositAccountId, match: g.match,
            reason: reason.trim(), overriddenBy: getPostedBy(),
          })
          refGuardOverridden = true
        } else {
          showToast(g.reasons[0], 'error'); return
        }
      } else if (g.verdict === 'warn') {
        const ok = window.confirm(`${g.reasons[0]}\n\nPost anyway?`)
        if (!ok) return
      }
    }


    if (receiptType === 'customer') {
      if (!paymentState.selectedCustomer) { showToast('Select a customer first', 'error'); return }
      if (!arAccount) { showToast('Accounts Receivable (1050) not found — check Chart of Accounts', 'error'); return }
      if (paymentState.allocatedTotal > amount + 0.5) {
        showToast('Invoice allocations exceed payment amount. Reduce allocations.', 'error'); return
      }
      if (paymentState.unallocatedCredit > 0.5) {
        const nm = (paymentState.selectedCustomer as any).company || paymentState.selectedCustomer.name || 'this customer'
        const fmt = (n: number) => Math.round(n).toLocaleString()
        // What is still unpaid on their invoices after this receipt's matching. If any of it
        // could have taken the unmatched money, this is not an overpayment: it is a receipt
        // that was not matched. Posting it that way leaves the balance right but the invoice
        // still showing as unpaid and overdue (Saleh Shop, 24 Nov 2026), so it is refused.
        const stillUnpaid = paymentState.allocations.reduce((sum, i) => sum + Math.max(0, i.remaining_amount - i.allocation), 0)
        if (stillUnpaid > 0.5) {
          const could = Math.min(stillUnpaid, paymentState.unallocatedCredit)
          showToast(`TZS ${fmt(could)} of this receipt is not matched to any invoice, but ${nm} still has TZS ${fmt(stillUnpaid)} unpaid on invoices. Press "Auto Allocate (FIFO)" in the invoice list below, or type the amounts, then post again.`, 'error')
          return
        }
        const ok = window.confirm(`This receipt is TZS ${fmt(paymentState.unallocatedCredit)} more than ${nm} currently owes.\n\nThe extra will sit as a credit on their account (they will show as in credit). Post anyway?`)
        if (!ok) return
      }
      // Same customer, same amount, within a week: the one duplicate the
      // reference checks cannot see. Warn and let the cashier decide.
      const cust = paymentState.selectedCustomer
      const sameAmount = await findSameAmountReceipt({ customerId: cust.id, amount, postingDate: form.date })
      if (sameAmount) {
        const nm = (cust as any).company || cust.name || 'This customer'
        if (!window.confirm(`${sameAmountMessage(nm, amount, sameAmount)}\n\nIf it is the same payment, press Cancel. If it is a separate payment, press OK to post.`)) return
      }
      await postCustomerReceipt(amount, overrideAudit, sameAmount)
    } else {
      if (!form.otherReceivedFrom.trim()) { showToast('Enter who paid', 'error'); return }
      if (!form.otherIncomeAccountId) { showToast('Select income / credit account', 'error'); return }
      await postOtherIncome(amount, refGuardOverridden)
    }
  }

  const postCustomerReceipt = async (amount: number, overrideAudit?: Record<string, string | undefined>, sameAmount?: SameAmountReceipt | null) => {
    if (!paymentState.selectedCustomer || !arAccount) return
    setPosting(true)
    const cust = paymentState.selectedCustomer

    try {
      const { data, error } = await supabase.rpc('post_trade_voucher', { p: {
        kind: 'cash_receipt', request_id: receiptKey.current, date: form.date, party_id: cust.id,
        amount, cash_id: form.depositAccountId, method: form.method, notes: form.narration,
        payment_ref: form.transactionId.trim(), override: !!overrideAudit, override_audit: overrideAudit, ref: form.ref,
        allocations: paymentState.allocations.filter(i => i.allocation > 0).map(i => ({ id: i.id, amount: i.allocation })),
      } })
      if (error) throw error
      if (form.transactionId.trim() && form.method !== 'cash') {
        learnRefShape(form.depositAccountId, form.transactionId.trim())
      }
      // Posted through the same-amount warning: put it on the super admin's bell.
      if (sameAmount) {
        recordSameAmountPosted({ voucherRef: data.ref, paymentRef: form.transactionId.trim(), depositAccountId: form.depositAccountId, hit: sameAmount, postedBy: getPostedBy() })
      }

      const allocCount = paymentState.allocations.filter(a => a.allocation > 0).length
      showToast(
        allocCount > 0
          ? `${data.ref} posted · ${allocCount} invoice${allocCount > 1 ? 's' : ''} settled · TZS ${paymentState.allocatedTotal.toLocaleString()}`
          : `${data.ref} posted · TZS ${amount.toLocaleString()} credit on account`
      )
      await resetFormAfterPost(data.ref)
    } catch (err: any) {
      showToast('' + (err.message || 'Something went wrong'), 'error')
    } finally {
      setPosting(false)
    }
  }

  const postOtherIncome = async (amount: number, refGuardOverridden = false) => {
    setPosting(true)
    try {
      const { data: journalRaw, error: jErr } = await insertJournalWithRetry({
        ref: 'JV-' + form.ref, posting_date: form.date,
        description: `Receipt — ${form.otherReceivedFrom} — ${form.ref}`,
        journal_type: 'cash_receipt', source_type: 'cash_receipt',
        source_ref: form.ref, posted_by: getPostedBy(), status: 'posted',
      })
      if (jErr || !journalRaw) throw new Error(jErr?.message || 'Journal insert failed')
      const journal = journalRaw

      const { error: jlErr } = await supabase.from('journal_lines').insert([
        { journal_id: journal.id, line_number: 1, account_id: form.depositAccountId, description: `Received from ${form.otherReceivedFrom}`, debit: amount, credit: 0 },
        { journal_id: journal.id, line_number: 2, account_id: form.otherIncomeAccountId, description: form.narration || form.otherReceivedFrom, debit: 0, credit: amount },
      ])
      if (jlErr) throw new Error('Journal lines: ' + jlErr.message)

      await Promise.all([
        supabase.rpc('update_account_balance', { p_account_id: form.depositAccountId, p_debit: amount, p_credit: 0 }),
        supabase.rpc('update_account_balance', { p_account_id: form.otherIncomeAccountId, p_debit: 0, p_credit: amount }),
      ])

      await supabase.from('vouchers').insert({
        ref: form.ref, type: 'cash_receipt', posting_date: form.date,
        description: `Receipt — ${form.otherReceivedFrom}`,
        total_amount: amount, status: 'posted', journal_id: journal.id,
        payment_method: form.method, notes: form.narration,
        payment_ref: form.transactionId.trim() || null,   // migration 027
        deposit_account_id: form.depositAccountId || null,  // ref guard
        ref_guard_override: refGuardOverridden,
        posted_by: getPostedBy(),
      })
      if (form.transactionId.trim() && form.method !== 'cash') {
        learnRefShape(form.depositAccountId, form.transactionId.trim())
      }

      // Describe the actual posting using the chosen deposit account so
      // the toast still tells the user where the money went. The old
      // "Cash"/"Bank" label was inferred from the (now removed) variant
      // prop; the deposit account name is the real source of truth.
      const depositAcc = accounts.find(a => a.id === form.depositAccountId)
      showToast(`${form.ref} posted · Dr ${depositAcc?.name || 'Cash/Bank'} · Cr Income`)
      await resetFormAfterPost()
    } catch (err: any) {
      showToast('' + (err.message || 'Something went wrong'), 'error')
    } finally {
      setPosting(false)
    }
  }

  const amount = parseFloat(form.amount) || 0
  const depositAcc = accounts.find(a => a.id === form.depositAccountId)
  // Only flag the empty reference in red once the user has actually started
  // the receipt (picked a deposit account and typed an amount). Shouting at
  // a blank form the moment it loads trains people to ignore the warning.
  const refMissing = isRefRequired(form.method) && !form.transactionId.trim()
    && !!form.depositAccountId && amount > 0 && receiptType !== 'batch'
  const journalPreview = (() => {
    if (amount <= 0 || !depositAcc) return null
    if (receiptType === 'customer' && paymentState.selectedCustomer && arAccount) {
      return { debit: { code: depositAcc.code, name: depositAcc.name }, credit: { code: arAccount.code, name: arAccount.name + ' (AR)' } }
    }
    if (receiptType === 'other' && form.otherIncomeAccountId) {
      const incAcc = accounts.find(a => a.id === form.otherIncomeAccountId)
      if (!incAcc) return null
      return { debit: { code: depositAcc.code, name: depositAcc.name }, credit: { code: incAcc.code, name: incAcc.name } }
    }
    return null
  })()

  // Unified page title — Bank Receipt was a redundant variant of the same
  // page (same business logic, only the default deposit account differed).
  // Removed in this rewrite; old bank-receipt routes still resolve to here.
  const pageTitle = 'Receipt Voucher'
  const pageSubtitle = 'Record money received from customers or other sources'

  const canPost = (() => {
    if (receiptType === 'batch') {
      // Batch validity is owned by the grid: each row carries its own
      // deposit account. Enable Post as long as AR exists and at least
      // one row is pending. The grid surfaces per-row "pick a deposit
      // account" errors itself.
      if (!arAccount) return false
      if (batchStatus.posting) return false
      return batchStatus.pendingCount > 0
    }
    if (!form.depositAccountId) return false
    if (amount <= 0) return false
    if (isRefRequired(form.method) && !form.transactionId.trim()) return false
    if (receiptType === 'customer') {
      if (!paymentState.selectedCustomer) return false
      if (paymentState.allocatedTotal > amount + 0.5) return false
      return true
    }
    return !!form.otherReceivedFrom.trim() && !!form.otherIncomeAccountId
  })()

  return (
    <VoucherPage
      title={pageTitle} icon="" subtitle={pageSubtitle} color="rgba(0,229,160,.12)"
      onPost={post}
      postLabel={
        receiptType === 'batch'
          ? (batchStatus.posting ? 'Posting batch…' : `Post Batch (${batchStatus.pendingCount} pending)`)
          : (posting ? 'Posting…' : `Post ${pageTitle}`)
      }
      postDisabled={!canPost || posting || batchStatus.posting}
      postDisabledReason={!canPost ? (
        receiptType === 'batch' ? 'Add at least one row with a customer and amount, and pick a deposit account.'
        // Name the reference specifically when that's the only thing blocking,
        // otherwise the generic hint sends people hunting through the form.
        : refMissing ? `${refLabel(form.method)} is required for ${methodLabel(form.method)} receipts.`
        : receiptType === 'customer' ? 'Select customer, enter amount, pick deposit account. Allocations must not exceed payment.'
        : 'Enter who paid, amount, and select deposit + income accounts.'
      ) : undefined}
      journalNote={
        receiptType === 'batch' ? 'Dr Cash/Bank · Cr AR (1050) — one voucher per row'
        : receiptType === 'customer' ? 'Dr Cash/Bank · Cr AR (1050) · Invoice allocations'
        : 'Dr Cash/Bank · Cr Income'
      }
    >
      {/* Type toggle */}
      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ fontSize: 11, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 10 }}>
          What kind of receipt is this?
        </div>
        <div className="mobile-stack-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 10 }}>
          {([
            { key: 'customer', title: 'Customer Receipt',          sub: 'One customer · Settles open invoices · Reduces AR',         color: '#00e5a0' },
            { key: 'batch',    title: 'Customer Receipt — Batch',  sub: 'Many customers in one entry · Each posts as its own voucher', color: '#3d8bff' },
            { key: 'other',    title: 'Other Income / Deposit',    sub: 'Refunds, interest, misc · Not AR-related',                  color: '#d4874a' },
          ] as const).map(opt => (
            <button key={opt.key} onClick={() => setReceiptType(opt.key)}
              style={{
                background: receiptType === opt.key ? `${opt.color}1a` : 'var(--surface2)',
                border: `1px solid ${receiptType === opt.key ? opt.color : 'var(--border)'}`,
                borderRadius: 'var(--r)', padding: '12px 16px', cursor: 'pointer', textAlign: 'left',
              }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <div style={{
                  width: 16, height: 16, borderRadius: '50%',
                  border: `2px solid ${receiptType === opt.key ? opt.color : 'var(--border)'}`,
                  background: receiptType === opt.key ? opt.color : 'transparent', flexShrink: 0,
                }} />
                <div style={{ fontSize: 13, fontWeight: 700, color: receiptType === opt.key ? opt.color : 'var(--text)' }}>
                  {opt.title}
                </div>
              </div>
              <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 6, lineHeight: 1.4 }}>{opt.sub}</div>
            </button>
          ))}
        </div>
      </div>

      {/* Date + deposit account — shared across ALL modes. We render this
          at the top in batch mode (so the grid below knows where to deposit)
          and inline inside the Receipt Details card in single modes. To
          keep the JSX simple, we conditionally render two whole layouts. */}

      {receiptType === 'batch' ? (
        <>
          {/* Slim shared header for batch mode — only Date + Ref Prefix.
              Deposit Account is now per-row (each customer may have paid
              into a different bank), so it doesn't belong in the header. */}
          <div className="card" style={{ marginBottom: 16 }}>
            <div className="card-title" style={{ marginBottom: 12 }}>Batch Header</div>
            <div className="form-row">
              <FG label="Voucher Ref Prefix" req><input className="form-input" value={form.ref} readOnly /></FG>
              <FG label="Posting Date" req>{dateField}</FG>
            </div>
            <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 6, fontFamily: 'var(--mono)' }}>
              Each row picks its own deposit account (different customers may have paid into different banks). Method label is auto-derived from the chosen account. New rows default to the last-picked account.
            </div>
          </div>

          {arAccount && (
            <CustomerReceiptBatchInner
              postingDate={form.date}
              initialDepositAccountId={form.depositAccountId}
              arAccountId={arAccount.id}
              cashAccounts={cashAccounts}
              onStatusChange={setBatchStatus}
              onReady={(fn: () => Promise<{ ok: number; fail: number }>) => { batchPostRef.current = fn }}
              showToast={showToast}
            />
          )}
          {!arAccount && (
            <div className="card" style={{ background: 'rgba(255,71,87,.08)', border: '1px solid rgba(255,71,87,.3)', color: 'var(--red)' }}>
              Accounts Receivable (1050) not found in Chart of Accounts. Add it first to enable batch receipts.
            </div>
          )}
        </>
      ) : (
        <>
          {/* Single-receipt layout: shared details + accounting + customer flow */}
          <div className="grid g2" style={{ gap: 20 }}>
            <div className="card">
              <div className="card-title" style={{ marginBottom: 16 }}>Receipt Details</div>
              <div className="form-row">
                <FG label="Voucher Ref" req><input className="form-input" value={form.ref} readOnly /></FG>
                <FG label="Date" req>{dateField}</FG>
              </div>

              {receiptType === 'other' && (
                <FG label="Received From" req>
                  <input className="form-input" placeholder="e.g. Supplier refund, Bank interest, Grant received"
                    value={form.otherReceivedFrom} onChange={e => set('otherReceivedFrom', e.target.value)} />
                </FG>
              )}

              <div className="form-row">
                <FG label="Amount (TZS)" req>
                  <input type="number" className="form-input"
                    style={{ fontFamily: 'var(--mono)', fontSize: 16, fontWeight: 700 }}
                    placeholder="0" value={form.amount}
                    onChange={e => set('amount', e.target.value)} />
                </FG>
                {/* Always rendered now, including for cash. It used to be
                    hidden on cash, which meant the field silently appeared
                    and disappeared as the deposit account changed. It is
                    required for every non-cash method. */}
                <FG label={refLabel(form.method)} req={isRefRequired(form.method)}>
                  <input className="form-input"
                    style={refMissing ? { borderColor: 'var(--red)' } : undefined}
                    placeholder={refPlaceholder(form.method)}
                    value={form.transactionId} onChange={e => set('transactionId', e.target.value)} />
                  {refMissing && (
                    <div style={{ fontSize: 11, color: 'var(--red)', marginTop: 6 }}>
                      Required for {methodLabel(form.method)}. This is what Finance matches against the statement.
                    </div>
                  )}
                </FG>
              </div>

              <FG label="Narration"><textarea className="form-input" rows={2}
                style={{ resize: 'none', fontSize: 12 }}
                placeholder="Purpose of payment, any notes for the ledger…"
                value={form.narration} onChange={e => set('narration', e.target.value)} /></FG>
            </div>

            <div className="card">
              <div className="card-title" style={{ marginBottom: 16 }}>Accounting</div>
              <FG label="Deposit To (Cash / M-Pesa / Bank)" req>
                <select className="form-input" value={form.depositAccountId} onChange={e => set('depositAccountId', e.target.value)}>
                  <option value="">— Select account —</option>
                  {cashAccounts.map(a => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
                </select>
                {form.depositAccountId && (
                  <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 6, fontFamily: 'var(--mono)' }}>
                    Method: <span style={{ color: 'var(--accent)' }}>{methodLabel(form.method)}</span> <span style={{ color: 'var(--text3)' }}>(auto-detected from account)</span>
                  </div>
                )}
              </FG>

              {receiptType === 'customer' ? (
                <div style={{ padding: 12, background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--r)', marginTop: 10 }}>
                  <div style={{ fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', marginBottom: 4 }}>Credit Account</div>
                  <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--text2)' }}>
                    {arAccount ? `${arAccount.code} — ${arAccount.name}` : 'AR account not found'}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4, lineHeight: 1.4 }}>
                    Locked to Accounts Receivable. The payment reduces specific open invoices below.
                  </div>
                </div>
              ) : (
                <FG label="Income / Credit Account" req>
                  <select className="form-input" value={form.otherIncomeAccountId} onChange={e => set('otherIncomeAccountId', e.target.value)}>
                    <option value="">— Select account —</option>
                    {accounts.filter(a => ['4010','4011','4020','4110','2070','2085'].includes(a.code) || a.category === 'Other Income')
                      .map(a => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
                  </select>
                </FG>
              )}

              {journalPreview && (
                <div style={{ background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--r)', padding: 14, marginTop: 14 }}>
                  <div style={{ fontSize: 10, fontFamily: 'var(--mono)', color: 'var(--text3)', textTransform: 'uppercase', marginBottom: 10 }}>Journal Preview</div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, padding: '5px 0', borderBottom: '1px solid var(--border)' }}>
                    <span style={{ color: 'var(--blue)' }}>Dr {journalPreview.debit.code} — {journalPreview.debit.name}</span>
                    <span style={{ fontFamily: 'var(--mono)', color: 'var(--blue)' }}>{amount.toLocaleString()}</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, padding: '5px 0' }}>
                    <span style={{ color: 'var(--green)' }}>Cr {journalPreview.credit.code} — {journalPreview.credit.name}</span>
                    <span style={{ fontFamily: 'var(--mono)', color: 'var(--green)' }}>{amount.toLocaleString()}</span>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Customer flow (single) */}
          {receiptType === 'customer' && (
            <div className="card" style={{ marginTop: 16 }}>
              <div className="card-title" style={{ marginBottom: 12 }}>Customer & Invoice Allocation</div>
              <CustomerPaymentFlow
                voucherRef={form.ref}
                postingDate={form.date}
                amount={amount}
                paymentMethod={form.method}
                transactionId={form.transactionId}
                narration={form.narration}
                depositAccountId={form.depositAccountId}
                onChange={handlePaymentChange}
                initialCustomerId={prefill?.customerId}
              />
            </div>
          )}
        </>
      )}

      {toast && <Toast message={toast} type={toastType} onClose={() => setToast('')} />}
    </VoucherPage>
  )
}
