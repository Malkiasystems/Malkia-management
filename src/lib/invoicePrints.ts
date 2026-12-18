// Invoice print tracking.
//
// Every time an invoice is sent to the printer from MalkiaOS it is recorded
// (invoice_prints): who, when, and which copy it is. The first print is the
// original and prints clean. Every later print is stamped as a copy, with the
// name of the person reprinting it, so extra copies are visible on the paper
// and in the invoice list.
//
// MalkiaOS only knows that Print was pressed. It cannot see whether the print
// was then cancelled, or how many sheets were chosen in the printer window.
import { useCallback, useEffect, useState } from 'react'
import { supabase } from './supabase'

export interface PrintEvent { copy_no: number; by: string; at: string }
export interface PrintInfo { me: string; prints: number; history: PrintEvent[] }

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
const stampTime = (d: Date) =>
  d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) + ', ' +
  d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

export async function loadPrintInfo(ref: string): Promise<PrintInfo | null> {
  const { data, error } = await supabase.rpc('invoice_print_info', { p_ref: ref })
  if (error || !data) return null
  return data as PrintInfo
}

/** One-line summary for a header or a list cell. Empty when never printed. */
export function printSummary(history: PrintEvent[]): string {
  if (!history.length) return ''
  const last = history[history.length - 1]
  return `Printed ${history.length === 1 ? 'once' : history.length + ' times'} · last by ${last.by}`
}

/**
 * The invoice markup to hand to the printer. The original (first print) is
 * returned untouched. A reprint gets a red strip along the top naming the copy
 * number, who is reprinting and when, and a faint COPY mark across the page.
 * If the print history could not be loaded, nothing is stamped: better a clean
 * page than a wrong copy number.
 */
// The COPY mark is kept small and faint: the invoice's display font is very
// wide, and a large mark ran off the page and sat across the figures.
function copyStampHtml(info: PrintInfo, now: Date): string {
  const strip = `COPY ${info.prints + 1} · Reprinted by ${esc(info.me)} · ${stampTime(now)}`
  return `<div style="position:absolute;top:0;left:0;right:0;height:18px;background:#b91c1c;color:#fff;font:700 9px/18px 'DM Mono',ui-monospace,monospace;letter-spacing:.12em;text-align:center;text-transform:uppercase;z-index:5">${strip}</div>` +
    `<div style="position:absolute;top:540px;left:0;right:0;text-align:center;font:800 92px/1 Syne,Arial,sans-serif;letter-spacing:.04em;color:rgba(185,28,28,.045);transform:rotate(-24deg);pointer-events:none;z-index:4">COPY</div>`
}

export function stampedInvoiceHtml(invoiceHtml: string, info: PrintInfo | null, now = new Date()): string {
  if (!info || info.prints < 1) return invoiceHtml
  return `<div style="position:relative;width:794px;margin:0 auto">${invoiceHtml}${copyStampHtml(info, now)}</div>`
}

/**
 * Same stamp for a saved picture (Save PNG), which is how invoices are often
 * printed. Puts the stamp on the invoice on screen just for the moment the
 * picture is taken; call the returned function to take it off again.
 * Does nothing for the original.
 */
export function stampForImage(el: HTMLElement | null, info: PrintInfo | null, now = new Date()): () => void {
  if (!el || !info || info.prints < 1) return () => {}
  const holder = document.createElement('div')
  holder.innerHTML = copyStampHtml(info, now)
  const nodes = Array.from(holder.children) as HTMLElement[]
  const before = el.style.position
  el.style.position = 'relative'
  nodes.forEach(n => el.appendChild(n))
  let done = false
  return () => {
    if (done) return
    done = true
    nodes.forEach(n => { try { n.remove() } catch { /* already gone */ } })
    el.style.position = before
  }
}

/**
 * Print history for the invoice on screen. `recordPrint()` is called right
 * after the print window opens: it updates the count at once (so a second
 * click is already a copy) and saves the record in the background. The print
 * itself never waits on the network, because a browser blocks a print window
 * that is opened after a pause.
 */
export function useInvoicePrints(ref: string | null | undefined) {
  const [info, setInfo] = useState<PrintInfo | null>(null)
  useEffect(() => {
    let live = true
    setInfo(null)
    if (ref) loadPrintInfo(ref).then(i => { if (live) setInfo(i) })
    return () => { live = false }
  }, [ref])
  const recordPrint = useCallback(() => {
    if (!ref) return
    setInfo(i => i ? { ...i, prints: i.prints + 1, history: [...i.history, { copy_no: i.prints + 1, by: i.me, at: new Date().toISOString() }] } : i)
    supabase.rpc('invoice_print_log', { p_ref: ref }).then(({ error }) => {
      if (error) console.error('[invoice-print] could not record the print:', error.message)
    })
  }, [ref])
  return { info, recordPrint }
}

/** Print history for many invoices at once, for a list. Keyed by invoice number. */
export async function loadPrintHistories(refs: string[]): Promise<Map<string, PrintEvent[]>> {
  const out = new Map<string, PrintEvent[]>()
  const unique = [...new Set(refs.filter(Boolean))]
  for (let i = 0; i < unique.length; i += 150) {
    const { data, error } = await supabase.from('invoice_prints')
      .select('voucher_ref, copy_no, printed_by_name, created_at')
      .in('voucher_ref', unique.slice(i, i + 150)).order('copy_no').limit(5000)
    if (error) break
    for (const r of (data || []) as any[]) {
      const list = out.get(r.voucher_ref) || []
      list.push({ copy_no: r.copy_no, by: r.printed_by_name, at: r.created_at })
      out.set(r.voucher_ref, list)
    }
  }
  return out
}
