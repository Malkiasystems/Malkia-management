import { createClient } from 'jsr:@supabase/supabase-js@2'
import { contactMessage, readMessageInput } from './messages.ts'
import { accountPdf } from './pdf.ts'
import {
  type StatementCompany,
  type StatementCustomer,
  type StatementLine,
  type StatementLogo,
  statementPdf,
  type StatementVoucher,
} from './statement.ts'
import {
  currentTemplate,
  documentSlot,
  money,
  renderedBody,
  slots,
  type Voucher,
  voucherTypes,
} from './documents.ts'

const url = Deno.env.get('SUPABASE_URL')!
const db = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'OPTIONS, POST',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
}
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers })
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const columns = 'id,ref,type,posting_date,total_amount,payment_method,payment_terms,due_date'
type Template = {
  slot: string
  name: string
  sid: string
  body: string
  created_at: string
  resubmitted_at: string | null
}

async function approvedTemplates() {
  const [rows, settings] = await Promise.all([
    db.from('wa_templates').select('slot,name,sid,body,created_at,resubmitted_at').in('slot', slots)
      .eq('status', 'approved').eq('is_active', true).eq('has_media', true).eq('category', 'UTILITY').or(
        'meta_category.is.null,meta_category.eq.UTILITY',
      ).throwOnError(),
    db.from('system_settings').select('key,value').in('key', [
      'wa_account_changed_at',
      ...slots.map((s) => 'wa_template_' + s),
    ]).throwOnError(),
  ])
  const values = new Map(settings.data!.map((r) => [r.key, r.value]))
  const moved = Date.parse(String(values.get('wa_account_changed_at') || '').replace(/"/g, ''))
  const result = new Map<string, Template>()
  for (const t of rows.data! as Template[]) {
    const value = values.get('wa_template_' + t.slot)
    const config = typeof value === 'string' ? JSON.parse(value) : value
    if (config?.sid === t.sid && currentTemplate(t, moved)) result.set(t.slot, t)
  }
  return result
}

async function allRows<T>(
  read: (start: number, end: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
) {
  const result: T[] = []
  for (let start = 0;; start += 500) {
    const { data, error } = await read(start, start + 499)
    if (error) throw Error(error.message)
    result.push(...(data || []))
    if (!data || data.length < 500) return result
  }
}
async function sendVia(fn: string, body: Record<string, unknown>) {
  const res = await fetch(url + '/functions/v1/' + fn, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
      'Content-Type': 'application/json',
      'x-internal-key': Deno.env.get('WA_INTERNAL_KEY')!,
    },
    body: JSON.stringify(body),
  })
  const result = await res.json()
  if (!res.ok || !result.ok) throw Error(result.error || 'WhatsApp could not confirm the send.')
}

async function statementLogo(logoUrl: string | null): Promise<StatementLogo | undefined> {
  const bucket = db.storage.from('company-assets')
  const base = bucket.getPublicUrl('').data.publicUrl
  if (!logoUrl?.startsWith(base)) return
  const path = logoUrl.slice(base.length).split('?')[0]
  const kind = /\.png$/i.test(path) ? 'png' : /\.jpe?g$/i.test(path) ? 'jpg' : null
  if (!kind) return
  const { data } = await bucket.download(path)
  if (data) return { bytes: new Uint8Array(await data.arrayBuffer()), kind }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers })
  if (req.method !== 'POST') return reply({ error: 'POST required.' }, 405)
  const auth = req.headers.get('authorization') || ''
  if (!auth.startsWith('Bearer ')) return reply({ error: 'Sign in to MalkiaOS.' }, 401)
  try {
    const caller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: auth } },
    })
    const [identity, inbox, customers] = await Promise.all([
      caller.auth.getUser(auth.slice(7)),
      caller.rpc('circle_staff_can', { p_perm: 'crm.inbox' }),
      caller.rpc('circle_staff_can', { p_perm: 'customers.view' }),
    ])
    if (!identity.data.user) return reply({ error: 'Sign in to MalkiaOS.' }, 401)
    if (inbox.data !== true || customers.data !== true) {
      return reply({ error: 'Customer and WhatsApp Inbox access are required.' }, 403)
    }
    const { input: b, file } = await readMessageInput(req).catch(() => ({ input: null, file: null }))
    if (
      !b || !uuid.test(b.customerId) ||
      !['options', 'send', 'message-options', 'send-message'].includes(b.action)
    ) {
      return reply({ error: 'Choose a customer.' }, 400)
    }
    const { data: c, error } = await caller.from('customers').select(
      'id,name,company,customer_number,whatsapp,no_contact,stage_paused,contact_person,address,balance,credit_limit,payment_terms,credit_days',
    ).eq('id', b.customerId).maybeSingle()
    if (error) throw error
    if (!c) return reply({ error: 'Customer unavailable.' }, 404)
    if (c.no_contact) return reply({ error: 'This customer has declined contact.' }, 403)
    if (!c.whatsapp) return reply({ error: 'Add a WhatsApp number to this customer first.' }, 409)
    const actor = identity.data.user.id
    async function once(key: string, send: () => Promise<void>) {
      if (!uuid.test(b.requestId)) return reply({ error: 'Reopen the chooser and try again.' }, 400)
      const claim = await db.from('wa_customer_document_requests').insert({
        id: b.requestId,
        actor_id: actor,
        customer_id: b.customerId,
        document_key: key,
      })
      if (claim.error?.code === '23505') {
        const { data: prior } = await db.from('wa_customer_document_requests').select('accepted').eq(
          'id',
          b.requestId,
        ).eq('actor_id', actor).eq('customer_id', b.customerId).eq('document_key', key).maybeSingle()
          .throwOnError()
        return prior?.accepted ? reply({ accepted: true }) : reply(
          { error: 'This send was already attempted. Check the WhatsApp Inbox before sending again.' },
          409,
        )
      }
      if (claim.error) throw claim.error
      await send()
      await db.from('wa_customer_document_requests').update({ accepted: true }).eq('id', b.requestId)
        .throwOnError()
      return reply({ accepted: true })
    }
    if (b.action === 'message-options' || b.action === 'send-message') {
      return await contactMessage(db, c, b, file, reply, once, sendVia)
    }
    const accounting = await caller.rpc('circle_staff_can', { p_perm: 'accounting.view' })
    if (accounting.error) throw accounting.error
    if (b.action === 'send' && b.documentId === 'statement' && !accounting.data) {
      return reply({ error: 'Accounting access is required to send statements.' }, 403)
    }
    const templates = await approvedTemplates()
    const vouchers = () =>
      caller.from('vouchers').select(columns).eq('customer_id', c.id).eq('status', 'posted').in(
        'type',
        voucherTypes,
      )
    const invoiceLedger = () =>
      caller.from('customer_ledger_entries').select('document_ref,remaining_amount').eq('customer_id', c.id)
        .eq('document_type', 'invoice')
    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Dar_es_Salaam',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date())
    if (b.action === 'options') {
      const [docs, entries] = await Promise.all([
        allRows<Voucher>((a, z) =>
          vouchers().order('posting_date', { ascending: false }).order('ref', { ascending: false }).range(
            a,
            z,
          )
        ),
        allRows<{ document_ref: string; remaining_amount: number }>((a, z) =>
          invoiceLedger().order('id').range(a, z)
        ),
      ])
      const remaining = new Map(
        entries.filter((e) => e.remaining_amount != null).map(
          (e) => [e.document_ref, Number(e.remaining_amount)],
        ),
      )
      return reply({
        phone: c.whatsapp,
        date,
        canStatement: accounting.data === true,
        statementTemplate: templates.get('statement_pdf')?.name || null,
        documents: docs.map((v) => ({
          id: v.id,
          ref: v.ref,
          date: v.posting_date,
          amount: v.total_amount,
          kind: v.type === 'sales_invoice' ? 'invoice' : 'receipt',
          template: templates.get(documentSlot(v, remaining.get(v.ref)))?.name || null,
        })),
      })
    }

    if (!uuid.test(b.requestId) || (b.documentId !== 'statement' && !uuid.test(b.documentId))) {
      return reply({ error: 'Choose a document.' }, 400)
    }
    if (b.expectedPhone !== c.whatsapp) {
      return reply({ error: 'The customer’s WhatsApp number changed. Reopen the chooser.' }, 409)
    }
    let v: Voucher | null = null
    let slot = 'statement_pdf'
    if (b.documentId !== 'statement') {
      const { data } = await vouchers().eq('id', b.documentId).maybeSingle().throwOnError()
      if (!data) return reply({ error: 'This document is no longer available for this customer.' }, 404)
      v = data as Voucher
      let remaining: number | undefined
      if (v.type === 'sales_invoice') {
        const { data: entry } = await invoiceLedger().eq('document_ref', v.ref).maybeSingle().throwOnError()
        if (entry?.remaining_amount != null) remaining = Number(entry.remaining_amount)
      }
      slot = documentSlot(v, remaining)
    }
    const tpl = templates.get(slot)
    if (!tpl || tpl.name !== b.expectedTemplate || (!v && date !== b.expectedDate)) {
      return reply({ error: 'Document or template details changed. Reopen the chooser.' }, 409)
    }
    async function buildStatement(customer: StatementCustomer) {
      const [lines, settings] = await Promise.all([
        allRows<StatementLine>((a, z) =>
          caller.from('customer_ledger_entries')
            .select('posting_date,document_ref,document_type,amount,description,due_date,is_open,remaining_amount')
            .eq('customer_id', b.customerId).lte('posting_date', date)
            .order('posting_date').order('amount', { ascending: false }).order('id').range(a, z)
        ),
        // Company settings use server credentials after the accounting permission check.
        db.from('company_settings').select(
          'company_name,tagline,address,phone,email,website,tin,logo_url,logo_position,logo_height_px,bank_name,bank_account_number,bank_account_name,bank_branch,mpesa_till_number,mpesa_business_number,statement_footer_note',
        ).eq('id', 'company').single().throwOnError(),
      ])
      const brand = settings.data as StatementCompany
      const refs = [...new Set(lines.map((line: StatementLine) => line.document_ref).filter(Boolean))]
      const metadata: StatementVoucher[] = []
      for (let start = 0; start < refs.length; start += 75) {
        const { data } = await caller.from('vouchers').select('ref,payment_method,notes')
          .in('ref', refs.slice(start, start + 75)).throwOnError()
        metadata.push(...(data || []))
      }
      return statementPdf(customer, brand, date, lines, metadata, await statementLogo(brand.logo_url))
    }
    return await once(b.documentId, async () => {
      if (v?.type === 'sales_invoice' || v?.type === 'cash_sale') {
        await sendVia(v.type === 'sales_invoice' ? 'wa-invoice' : 'wa-risiti', {
          ref: v.ref,
          expected_phone: c.whatsapp,
          ...(b.requireTemplate === true ? { required_template_sid: tpl.sid } : {}),
        })
      } else {
        const document = v
          ? {
            bytes: await accountPdf(
              { name: c.company || c.name, customer_number: c.customer_number }, v.posting_date, v, [],
            ),
            closingBalance: 0,
          }
          : await buildStatement(c)
        const path = 'customer-documents/' + c.id + '/' + b.requestId + '/' + (v ? 'Receipt' : 'Statement') +
          '.pdf'
        const bucket = db.storage.from('receipts')
        const uploaded = await bucket.upload(path, document.bytes, { contentType: 'application/pdf' })
        if (uploaded.error) throw uploaded.error
        const signed = await bucket.createSignedUrl(path, 7 * 86400)
        if (signed.error || !signed.data?.signedUrl) throw Error('Could not prepare the PDF link.')
        const vars = v ? { '1': v.ref, '2': money(v.total_amount), '3': signed.data.signedUrl } : {
          '1': date,
          '2': money(document.closingBalance),
          '3': signed.data.signedUrl,
        }
        await sendVia('wa-send', {
          phone: c.whatsapp,
          name: c.company || c.name,
          purpose: v ? 'receipt' : 'support',
          source: 'malkiaos',
          body: renderedBody(tpl.body, vars),
          content_sid: tpl.sid,
          variables: vars,
        })
      }
    })
  } catch (err) {
    console.error(
      'Customer document request failed:',
      err instanceof Error ? err.message : 'data operation failed',
    )
    return reply({
      error:
        'Could not confirm the request. If you clicked Send, check the WhatsApp Inbox before trying again.',
    }, 502)
  }
})
