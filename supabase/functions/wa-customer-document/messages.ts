import type { SupabaseClient } from 'jsr:@supabase/supabase-js@2'
import { currentTemplate, renderedBody, slots } from './documents.ts'

type Customer = { id: string; name: string; company: string | null; whatsapp: string; stage_paused: boolean }
type Input = {
  action: string
  expectedPhone?: string
  mode?: string
  text?: string
  purpose?: string
  templateId?: string
  templateSid?: string
  variables?: Record<string, string>
  requestId?: string
}
type ProviderSend = (fn: string, payload: Record<string, unknown>) => Promise<void>
type Once = (key: string, send: () => Promise<void>) => Promise<Response>
type Reply = (data: unknown, status?: number) => Response

// Match the number format used by wa-send and by the inbound webhook.
function recipient(raw: string) {
  const clean = raw.replace(/[^\d+]/g, '')
  if (/^\+[1-9]\d{6,14}$/.test(clean)) return clean
  const n = clean.replace(/^\+/, '')
  if (/^0\d{9}$/.test(n)) return '+255' + n.slice(1)
  if (/^[67]\d{8}$/.test(n)) return '+255' + n
  if (/^255\d{9}$/.test(n)) return '+' + n
  if (/^2550\d{9}$/.test(n)) return '+255' + n.slice(4)
  return null
}

export async function readMessageInput(req: Request) {
  if (!req.headers.get('content-type')?.includes('multipart/form-data')) {
    return { input: await req.json(), file: null }
  }
  const form = await req.formData()
  const file = form.get('attachment')
  return { input: JSON.parse(String(form.get('message'))), file: file instanceof File ? file : null }
}

async function fileExtension(file: File, kind: string) {
  if (!file.size || file.size > (kind === 'image' ? 5 : 10) * 1024 * 1024) return null
  const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer())
  const starts = (signature: number[]) => signature.every((v, i) => bytes[i] === v)
  if (kind === 'pdf' && starts([0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf'
  if (kind === 'image' && starts([0xff, 0xd8, 0xff])) return 'jpg'
  if (kind === 'image' && starts([137, 80, 78, 71, 13, 10, 26, 10])) return 'png'
  return null
}

export async function contactMessage(
  db: SupabaseClient,
  c: Customer,
  b: Input,
  file: File | null,
  reply: Reply,
  once: Once,
  sendVia: ProviderSend,
) {
  const phone = recipient(c.whatsapp)
  if (!phone) return reply({ error: 'Update the customer’s WhatsApp number before sending.' }, 409)
  const now = Date.now()
  const [inbound, contact, registry, move] = await Promise.all([
    db.from('wa_messages').select('created_at').eq('phone', phone).eq('direction', 'in').order('created_at', {
      ascending: false,
    }).limit(1).maybeSingle().throwOnError(),
    db.from('wa_contacts').select('consent_marketing').eq('phone', phone).maybeSingle().throwOnError(),
    db.from('wa_templates').select(
      'id,name,language,sid,category,meta_category,slot,has_media,media_kind,body,buttons,created_at,resubmitted_at',
    ).eq('is_active', true).eq('status', 'approved').order('name').throwOnError(),
    db.from('system_settings').select('value').eq('key', 'wa_account_changed_at').maybeSingle()
      .throwOnError(),
  ])
  const expires = inbound.data ? Date.parse(inbound.data.created_at) + 86400000 : 0
  const marketing = !!contact.data?.consent_marketing && !c.stage_paused
  const moved = Date.parse(String(move.data?.value || '').replace(/"/g, ''))
  const templates = (registry.data || []).filter((t) =>
    currentTemplate(t, moved) && ['UTILITY', 'MARKETING'].includes(t.meta_category || t.category) &&
    t.slot !== 'payslip' && t.slot !== 'login_code'
  )
    .map((t) => ({
      id: t.id,
      name: t.name,
      sid: t.sid,
      language: t.language,
      category: t.meta_category || t.category,
      slot: t.slot,
      body: t.body,
      buttons: (t.buttons || []).map((x: { title: string }) => x.title),
      media: t.has_media ? t.media_kind || 'pdf' : null,
      fields: [...new Set(Array.from(String(t.body).matchAll(/\{\{\s*(\d+)\s*\}\}/g), (m) => m[1]))].sort((
        a,
        b,
      ) => Number(a) - Number(b)),
    }))
  if (b.action === 'message-options') {
    return reply({
      phone,
      templates,
      marketing,
      windowEndsAt: expires ? new Date(expires).toISOString() : null,
      serverNow: now,
    })
  }
  if (b.expectedPhone !== phone) {
    return reply({ error: 'The recipient changed. Reopen WhatsApp to review the number.' }, 409)
  }
  const target = { phone, name: c.company || c.name, source: 'malkiaos' }
  if (b.mode === 'reply') {
    if (expires <= Date.now()) {
      return reply({ error: 'The reply window is closed. Choose an approved template.' }, 409)
    }
    if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > 1600) {
      return reply({ error: 'Enter a reply of up to 1,600 characters.' }, 400)
    }
    const purpose = b.purpose === 'marketing' ? 'marketing' : 'support'
    if (purpose === 'marketing' && !marketing) {
      return reply({ error: 'This contact is unavailable for marketing messages.' }, 403)
    }
    return once('reply:' + purpose, () => sendVia('wa-send', { ...target, body: b.text!.trim(), purpose }))
  }
  const tpl = templates.find((t) => t.id === b.templateId && t.sid === b.templateSid)
  if (b.mode !== 'template' || !tpl) {
    return reply({ error: 'This template is no longer available. Refresh the template list.' }, 409)
  }
  if (slots.includes(tpl.slot)) {
    return reply({ error: 'Choose the customer’s posted document to send this template.' }, 400)
  }
  if (tpl.category === 'MARKETING' && !marketing) {
    return reply({ error: 'This contact is unavailable for marketing messages.' }, 403)
  }
  const variables: Record<string, string> = {}
  for (const field of tpl.fields) {
    const value = b.variables?.[field]
    if (typeof value !== 'string' || !value.trim() || value.length > 1600 || /[\r\n\t]/.test(value)) {
      return reply({ error: 'Fill in each template field on one line.' }, 400)
    }
    variables[field] = value.trim()
  }
  const ext = file && tpl.media ? await fileExtension(file, tpl.media) : null
  if (tpl.media && !ext) {
    return reply({
      error: tpl.media === 'image' ? 'Choose a JPEG or PNG image up to 5 MB.' : 'Choose a PDF up to 10 MB.',
    }, 400)
  }
  return once('template:' + tpl.sid, async () => {
    if (tpl.media && file && ext) {
      const bucket = db.storage.from('receipts')
      const path = 'contact-messages/' + c.id + '/' + b.requestId + '/Attachment.' + ext
      const upload = await bucket.upload(path, await file.arrayBuffer(), {
        contentType: ext === 'pdf' ? 'application/pdf' : ext === 'jpg' ? 'image/jpeg' : 'image/png',
      })
      if (upload.error) throw upload.error
      const link = await bucket.createSignedUrl(path, 7 * 86400)
      if (link.error || !link.data?.signedUrl) throw Error('Could not prepare the attachment.')
      variables[String(Math.max(0, ...tpl.fields.map(Number)) + 1)] = link.data.signedUrl
    }
    await sendVia('wa-send', {
      ...target,
      body: renderedBody(tpl.body, variables),
      content_sid: tpl.sid,
      ...(Object.keys(variables).length ? { variables } : {}),
      purpose: tpl.category === 'MARKETING'
        ? 'marketing'
        : tpl.slot === 'receipt_text'
        ? 'receipt'
        : 'support',
    })
  })
}
