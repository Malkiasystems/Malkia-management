import { supabase } from './supabase'

/* Thin client for the wa-send edge function. Staff JWT auth: any active
   MalkiaOS user can send; the function logs everything to wa_messages.
   Reused by the command centre now and by receipt / order hooks next. */
const WA_SEND_URL = 'https://ebokhvibnypiomzqimfg.supabase.co/functions/v1/wa-send'

export type WaPurpose = 'otp' | 'receipt' | 'order' | 'checkout' | 'tip' | 'support' | 'marketing' | 'system'

export async function sendWhatsApp(opts: { phone: string; body: string; purpose?: WaPurpose; name?: string }) {
  const { data: s } = await supabase.auth.getSession()
  const token = s.session?.access_token
  if (!token) throw new Error('Ingia tena MalkiaOS (session imeisha).')
  const r = await fetch(WA_SEND_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ phone: opts.phone, body: opts.body, purpose: opts.purpose || 'support', name: opts.name, source: 'malkiaos' }),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j?.error || `wa-send ${r.status}`)
  return j as { ok: true; id: string; twilio_sid: string }
}

export const WA_ATTACHMENT_ACCEPT = '.jpg,.jpeg,.png,.pdf,.mp3,.ogg,.opus,.mp4'

export function waAttachmentInfo(file: File) {
  const extension = file.name.split('.').pop()?.toLowerCase()
  if (!extension || !WA_ATTACHMENT_ACCEPT.split(',').includes('.' + extension)) {
    throw new Error('Choose a JPG, PNG, PDF, MP3, Ogg Opus, or MP4 file.')
  }
  const supportsCaption = ['jpg', 'jpeg', 'png'].includes(extension)
  const maxMb = supportsCaption ? 5 : 16
  if (!file.size) throw new Error('Choose a file that is not empty.')
  if (file.size > maxMb * 1_000_000) throw new Error(`This attachment exceeds the ${maxMb} MB limit.`)
  return { supportsCaption }
}

async function prepareWhatsAppPhoto(file: File): Promise<File> {
  // Decode and re-encode as 8-bit sRGB JPEG. A valid JPEG/PNG container
  // can still carry a color profile or pixel format WhatsApp cannot accept.
  const image = await createImageBitmap(file).catch(() => {
    throw new Error('Could not open this photo. Choose a readable JPG or PNG file.')
  })
  try {
    const scale = Math.min(1, 2560 / Math.max(image.width, image.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.width * scale))
    canvas.height = Math.max(1, Math.round(image.height * scale))
    const ctx = canvas.getContext('2d', { alpha: false, colorSpace: 'srgb' })
    if (!ctx) throw new Error('Could not prepare this photo.')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height)

    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.9))
    if (blob?.type !== 'image/jpeg' || !blob.size) throw new Error('Could not convert this photo to JPG.')
    if (blob.size > 5_000_000) throw new Error('The converted photo exceeds 5 MB. Choose a smaller photo.')
    return new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: blob.type })
  } finally {
    image.close()
  }
}

export type WaUploadProgress = 'preparing' | 'uploading' | 'processing' | number

export async function sendWhatsAppAttachment(opts: {
  phone: string
  body: string
  purpose: WaPurpose
  file: File
  onProgress?: (progress: WaUploadProgress) => void
}) {
  opts.onProgress?.('preparing')
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) throw new Error('Ingia tena MalkiaOS (session imeisha).')

  const form = new FormData()
  form.set('phone', opts.phone)
  form.set('purpose', opts.purpose)
  form.set('body', opts.body)
  const { supportsCaption } = waAttachmentInfo(opts.file)
  form.set('file', supportsCaption ? await prepareWhatsAppPhoto(opts.file) : opts.file)

  return new Promise<string | null>((resolve, reject) => {
    const request = new XMLHttpRequest()
    const uncertain = 'Could not confirm the send. Check the conversation before trying again.'
    request.upload.onprogress = event => {
      if (event.lengthComputable && event.total > 0) {
        opts.onProgress?.(Math.min(100, Math.floor(event.loaded / event.total * 100)))
      }
    }
    request.upload.onload = () => opts.onProgress?.('processing')
    request.onerror = request.onabort = request.ontimeout = () => reject(new Error(uncertain))
    request.onload = () => {
      const result = request.response
      if (request.status === 404) {
        reject(new Error('Attachment sending is unavailable on this deployment.'))
      } else if (request.status < 200 || request.status >= 300 || result?.ok !== true) {
        reject(new Error(typeof result?.error === 'string' ? result.error : uncertain))
      } else {
        resolve(typeof result.warning === 'string' ? result.warning : null)
      }
    }
    request.open('POST', WA_SEND_URL + '-attachment')
    request.responseType = 'json'
    request.setRequestHeader('Authorization', `Bearer ${session.access_token}`)
    opts.onProgress?.('uploading')
    request.send(form)
  })
}

/* Branded PDF receipt: wa-receipt renders the A5 PDF server-side, vaults it
   in the private receipts bucket, and ships it via wa-send as a document. */
const WA_RECEIPT_URL = 'https://ebokhvibnypiomzqimfg.supabase.co/functions/v1/wa-receipt'

export async function sendWhatsAppReceiptPdf(ref: string) {
  const { data: s } = await supabase.auth.getSession()
  const token = s.session?.access_token
  if (!token) throw new Error('Ingia tena MalkiaOS (session imeisha).')
  const r = await fetch(WA_RECEIPT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ ref }),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j?.error || `wa-receipt ${r.status}`)
  return j as { ok: true; pdf: string; twilio_sid: string }
}

/* Sales-invoice (Ankara) PDF: wa-invoice is the invoice-only sender (digital
   copy notice instead of a signing area). Split from wa-receipt on 18 Nov 2026
   so invoice changes never touch the cash-sale receipt path.
   Safety net: if wa-invoice is unreachable or errors BEFORE sending (missing
   function, server error), fall back to the original wa-receipt sender so the
   customer still gets their invoice. Auth and bad-request errors are not
   retried: the old sender would fail the same way. */
const WA_INVOICE_URL = 'https://ebokhvibnypiomzqimfg.supabase.co/functions/v1/wa-invoice'

/* Cash-sale receipts go through wa-risiti (same receipt, plus a personal
   Malkia Circle join link). wa-receipt stays live as the safety net: if the
   new function is unreachable, missing, crashes, or says the voucher is not a
   cash sale, the old one sends the receipt exactly as before. */
const WA_RISITI_URL = 'https://ebokhvibnypiomzqimfg.supabase.co/functions/v1/wa-risiti'

export async function sendWhatsAppRisitiPdf(ref: string) {
  const { data: s } = await supabase.auth.getSession()
  const token = s.session?.access_token
  if (!token) throw new Error('Ingia tena MalkiaOS (session imeisha).')
  let r: Response
  try {
    r = await fetch(WA_RISITI_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ ref }),
    })
  } catch {
    return sendWhatsAppReceiptPdf(ref)          // network / function not reachable
  }
  const j = await r.json().catch(() => ({}))
  if (r.ok) return j as { ok: true; pdf: string; twilio_sid: string }
  // 502 = PDF was built but WhatsApp refused it: resending would not help.
  if (r.status === 404 || (r.status >= 500 && r.status !== 502) || j?.code === 'not_cash_sale') return sendWhatsAppReceiptPdf(ref)
  throw new Error(j?.error || `wa-risiti ${r.status}`)
}

export async function sendWhatsAppInvoicePdf(ref: string) {
  const { data: s } = await supabase.auth.getSession()
  const token = s.session?.access_token
  if (!token) throw new Error('Ingia tena MalkiaOS (session imeisha).')
  let r: Response
  try {
    r = await fetch(WA_INVOICE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ ref }),
    })
  } catch {
    return sendWhatsAppReceiptPdf(ref)          // network / function not reachable
  }
  const j = await r.json().catch(() => ({}))
  if (r.ok) return j as { ok: true; pdf: string; twilio_sid: string }
  // 502 = PDF was built but WhatsApp refused it: resending would not help.
  if (r.status === 404 || (r.status >= 500 && r.status !== 502)) return sendWhatsAppReceiptPdf(ref)
  throw new Error(j?.error || `wa-invoice ${r.status}`)
}

/* Payslip delivery: wa-payslip renders the payslip server-side from the payroll
   line, vaults it in the private payslips bucket and sends it to the
   employee's own WhatsApp number. Requires payroll rights (hrm.confidential). */
const WA_PAYSLIP_URL = 'https://ebokhvibnypiomzqimfg.supabase.co/functions/v1/wa-payslip'

export async function sendWhatsAppPayslip(lineId: string) {
  const { data: s } = await supabase.auth.getSession()
  const token = s.session?.access_token
  if (!token) throw new Error('Ingia tena MalkiaOS (session imeisha).')
  const r = await fetch(WA_PAYSLIP_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ line_id: lineId }),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j?.error || `wa-payslip ${r.status}`)
  return j as { ok: true; mode: 'freeform' | 'template'; twilio_sid: string; message_id: string; pdf: string }
}

/* Waiting list: tell a customer the product they asked for is back, from the
   business number. wa-waitlist picks an ordinary message inside the customer's
   24h window and the approved template outside it, logs the message (so it
   shows in the WhatsApp Inbox with delivery ticks) and marks the entry. */
const WA_WAITLIST_URL = 'https://ebokhvibnypiomzqimfg.supabase.co/functions/v1/wa-waitlist'

export async function sendWaitlistNotice(waitingId: string, percent: number, force = false) {
  const { data: s } = await supabase.auth.getSession()
  const token = s.session?.access_token
  if (!token) throw new Error('Sign in to MalkiaOS again (your session has ended).')
  const r = await fetch(WA_WAITLIST_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ waiting_id: waitingId, percent, force }),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) {
    const err = new Error(j?.error || `wa-waitlist ${r.status}`) as Error & { code?: string }
    err.code = j?.code
    throw err
  }
  return j as { ok: true; mode: 'freeform' | 'template'; message_id: string | null; marked: boolean; percent: number; price: number; retail: number }
}

/* Business-number templates (CRM > WhatsApp Templates): list with Meta's
   decision, check a draft against Meta's rules, submit a new one. */
const WA_TEMPLATES_URL = 'https://ebokhvibnypiomzqimfg.supabase.co/functions/v1/wa-templates'
// The login-code message is created by its own small function (action 'create_code').
const WA_LOGIN_CODE_TEMPLATE_URL = 'https://ebokhvibnypiomzqimfg.supabase.co/functions/v1/wa-login-code-template'

export async function waTemplates(payload: Record<string, unknown>) {
  const { data: s } = await supabase.auth.getSession()
  const token = s.session?.access_token
  if (!token) throw new Error('Sign in to MalkiaOS again (your session has ended).')
  const r = await fetch(payload.action === 'create_code' ? WA_LOGIN_CODE_TEMPLATE_URL : WA_TEMPLATES_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) {
    const err = new Error(j?.error || `wa-templates ${r.status}`) as Error & { problems?: string[] }
    err.problems = j?.problems
    throw err
  }
  return j as { ok: true; can_create?: boolean; account_changed_at?: string | null; templates?: any[]; problems?: string[]; submitted?: boolean; meta_name?: string; template?: any }
}

/* Broadcast (CRM > Broadcast): one approved template to many customers.
   Every message still goes through wa-send, so consent and no-contact hold. */
const WA_BROADCAST_URL = 'https://ebokhvibnypiomzqimfg.supabase.co/functions/v1/wa-broadcast'

export async function waBroadcast(payload: Record<string, unknown>) {
  const { data: s } = await supabase.auth.getSession()
  const token = s.session?.access_token
  if (!token) throw new Error('Sign in to MalkiaOS again (your session has ended).')
  const r = await fetch(WA_BROADCAST_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(payload),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) {
    const err = new Error(j?.error || `wa-broadcast ${r.status}`) as Error & { problems?: string[] }
    err.problems = j?.problems
    throw err
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return j as any
}
