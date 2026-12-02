// @ts-nocheck
// wa-templates v6: WhatsApp templates managed from MalkiaOS.
// v2 added the two invoice messages that carry the invoice PDF (thank-you, part paid).
// v3 lets a template with no fixed use carry a PDF too (attach_pdf), for guides and
//    weekly lessons. Nothing changes for the slots that already exist.
// v4 adds an image as the other kind of attachment (attach: "pdf" | "image").
// v5 adds "resubmit": send an existing template to Meta again after the business number
//    moved to a new Meta account (templates are approved per Meta account). It makes a
//    fresh copy with the same wording at the provider, asks Meta to approve it, and points
//    our record (and the setting the senders read) at the copy. The old id is kept in
//    previous_sid. "list" marks the templates that still need this (needs_resend).
// v6 lets the wording, the examples and the button labels be edited on the way (resubmit
//    with body / samples / buttons). The blanks must stay the same, in number and order,
//    because the senders fill them by position; buttons keep their count and their ids.
//
// POST { action: "list" }      WhatsApp Inbox permission. Every registered template with
//                              Meta's current decision (refreshed from the provider).
// POST { action: "create", slot, name, category, body, samples, buttons, attach_pdf }
//                              Administrators only. Checks the draft against Meta's rules,
//                              creates it, asks Meta to approve it, records it.
// POST { action: "resubmit", id, body?, samples?, buttons? }
//                              Administrators only. See v5 above.
// Wording cannot be edited after submission (Meta's rule): a change is a new template.
// Slots that can be created here: back_in_stock, invoice_thanks_pdf, invoice_part_pdf, or none.
// The receipt, credit-invoice and payslip templates are tied to code, so they are listed but
// not replaced. A PDF template gets the file as one extra blank after the wording's own blanks.
// Meta's sample file is a real invoice PDF for the invoice slots, and a plain one-page
// sample document for a template with no fixed use.
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"

const sb = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } })

const KNOWN = { wa_template_statement_pdf: "statement_pdf", wa_template_receipt_text: "receipt_text", wa_template_receipt_pdf: "receipt_pdf", wa_template_invoice_pdf: "invoice_pdf", wa_template_payslip: "payslip", wa_template_back_in_stock: "back_in_stock", wa_template_invoice_thanks_pdf: "invoice_thanks_pdf", wa_template_invoice_part_pdf: "invoice_part_pdf" }
const CREATABLE_SLOTS = ["statement_pdf", "back_in_stock", "invoice_thanks_pdf", "invoice_part_pdf"]
// PDF slots: how many blanks the wording itself has. The file is the next blank after them.
const PDF_SLOTS = { statement_pdf: 2, invoice_thanks_pdf: 2, invoice_part_pdf: 5 }
const PDF_BLANKS = {
  statement_pdf: "{{1}} statement date, {{2}} closing balance",
  invoice_thanks_pdf: "{{1}} invoice number, {{2}} total",
  invoice_part_pdf: "{{1}} invoice number, {{2}} total, {{3}} amount paid, {{4}} balance, {{5}} when the balance is due",
}

async function caller(authHeader) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null
  const { data } = await sb.auth.getUser(authHeader.slice(7))
  const u = data && data.user
  if (!u) return null
  const cols = "id, is_active, full_name, permissions"
  let { data: row } = await sb.from("users").select(cols).eq("id", u.id).maybeSingle()
  if (!row && u.email) { const r2 = await sb.from("users").select(cols).ilike("email", u.email).maybeSingle(); row = r2.data }
  if (!row || !row.is_active) return null
  const perms = Array.isArray(row.permissions) ? row.permissions : []
  return { id: row.id, name: row.full_name, admin: perms.length >= 40, inbox: perms.length >= 40 || perms.includes("crm.inbox") }
}

async function twilio(method, url, body) {
  const auth = "Basic " + btoa(`${Deno.env.get("TWILIO_ACCOUNT_SID") || ""}:${Deno.env.get("TWILIO_AUTH_TOKEN") || ""}`)
  const r = await fetch(url, { method, headers: { authorization: auth, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined })
  const j = await r.json().catch(() => ({}))
  return { status: r.status, ok: r.status >= 200 && r.status < 300, body: j }
}

const mapStatus = (s) => {
  const v = String(s || "").toLowerCase()
  if (v === "approved" || v === "rejected" || v === "paused" || v === "disabled") return v
  if (v === "received" || v === "pending" || v === "unsubmitted") return "pending"
  return "unknown"
}

const blankNumbers = (body) => [...new Set([...String(body || "").matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1])))].sort((a, b) => a - b)
// A template with no fixed use that carries a PDF chosen at send time.
const ownAttach = (d) => d.slot ? "" : (d.attach === "image" ? "image" : (d.attach === "pdf" || d.attach_pdf === true) ? "pdf" : "")

// Meta's rules that can be checked before submitting. Returns a list of problems in plain words.
function problems(d) {
  const out = []
  const name = String(d.name || "")
  if (!/^[a-z][a-z0-9_]{2,60}$/.test(name)) out.push("The name must be lowercase letters, numbers and underscores, starting with a letter (for example malkia_back_in_stock_sw).")
  if (!["MARKETING", "UTILITY"].includes(d.category)) out.push("Choose whether this is a marketing or a service message.")
  const body = String(d.body || "")
  if (body.trim().length < 10) out.push("The message is too short.")
  if (body.length > 1024) out.push(`The message is ${body.length} characters; the limit is 1,024.`)
  if (/\n\n\n/.test(body)) out.push("Use at most one blank line between paragraphs.")
  const uniq = blankNumbers(body)
  uniq.forEach((n, i) => { if (n !== i + 1) out.push(`Blanks must be numbered {{1}}, {{2}}, {{3}} in order with none skipped (found {{${n}}} where {{${i + 1}}} was expected).`) })
  if (/\{\{[^}]*\}\}\s*\{\{/.test(body)) out.push("Two blanks cannot sit next to each other; put words between them.")
  if (/^\s*\{\{/.test(body)) out.push("The message cannot start with a blank.")
  if (/\}\}\s*$/.test(body)) out.push("The message cannot end with a blank.")
  if (/\{\{(?!\s*\d+\s*\}\})/.test(body)) out.push("A blank must be written as a number in double braces, like {{1}}.")
  const samples = d.samples || {}
  uniq.forEach((n) => { if (!String(samples[String(n)] || "").trim()) out.push(`Give an example for blank {{${n}}}; Meta requires one.`) })
  const buttons = Array.isArray(d.buttons) ? d.buttons : []
  if (buttons.length > 3) out.push("At most 3 buttons.")
  const seen = new Set()
  buttons.forEach((b, i) => {
    const t = String((b && b.title) || "").trim()
    if (!t) out.push(`Button ${i + 1} has no label.`)
    if (t.length > 20) out.push(`Button "${t}" is ${t.length} characters; the limit is 20.`)
    if (seen.has(t.toLowerCase())) out.push(`Two buttons have the same label "${t}".`)
    seen.add(t.toLowerCase())
  })
  if (d.slot && !CREATABLE_SLOTS.includes(d.slot)) out.push("This kind of template cannot be created from here.")
  if (d.slot === "back_in_stock" && uniq.length !== 4) out.push("The waiting-list message needs exactly four blanks, in this order: {{1}} customer name, {{2}} product, {{3}} discount percent, {{4}} price after discount.")
  if (d.slot && PDF_SLOTS[d.slot] !== undefined) {
    if (uniq.length !== PDF_SLOTS[d.slot]) out.push(`This document message needs exactly ${PDF_SLOTS[d.slot]} blanks, in this order: ${PDF_BLANKS[d.slot]}. The PDF is attached automatically.`)
    if (buttons.length) out.push("A PDF document message cannot have buttons.")
  }
  if (ownAttach(d) && buttons.length) out.push("A message that carries a PDF or an image cannot have buttons. Remove the buttons or choose no attachment.")
  return [...new Set(out)]
}

async function refresh(row) {
  if (!row.sid) return row
  const s = await twilio("GET", `https://content.twilio.com/v1/Content/${row.sid}/ApprovalRequests`)
  if (!s.ok) return row
  const w = (s.body && s.body.whatsapp) || {}
  const patch = { status: mapStatus(w.status), rejection_reason: w.rejection_reason || null, meta_category: w.category || row.meta_category || null, checked_at: new Date().toISOString() }
  await sb.from("wa_templates").update(patch).eq("id", row.id)
  return { ...row, ...patch }
}

// When the business number moved to another Meta account (null if it never did).
async function accountChangedAt() {
  const { data } = await sb.from("system_settings").select("value").eq("key", "wa_account_changed_at").maybeSingle()
  const t = data && data.value ? Date.parse(String(data.value).replace(/^"|"$/g, "")) : NaN
  return Number.isFinite(t) ? t : null
}
// Approved on the old Meta account and not sent again since the move: unusable on the number.
const needsResend = (row, changedAt) => {
  if (!changedAt || !row || !row.is_active || !row.sid) return false
  if (String(row.category || "").toUpperCase() === "AUTHENTICATION" || row.slot === "login_code") return false
  if (Date.parse(row.created_at) >= changedAt) return false
  return !row.resubmitted_at || Date.parse(row.resubmitted_at) < changedAt
}

// Templates created before this screen existed live only in system_settings; bring them into the register once.
async function importExisting() {
  const { data: settings } = await sb.from("system_settings").select("key, value").in("key", Object.keys(KNOWN))
  for (const s of settings || []) {
    let v = null
    try { v = typeof s.value === "string" ? JSON.parse(s.value) : s.value } catch (_e) { v = null }
    if (!v || !v.sid) continue
    const { data: have } = await sb.from("wa_templates").select("id").eq("sid", v.sid).maybeSingle()
    if (have) continue
    const c = await twilio("GET", `https://content.twilio.com/v1/Content/${v.sid}`)
    const types = (c.body && c.body.types) || {}
    const t = types["twilio/quick-reply"] || types["twilio/media"] || types["twilio/text"] || {}
    await sb.from("wa_templates").insert({
      slot: KNOWN[s.key], name: v.name || (c.body && c.body.friendly_name) || s.key, sid: v.sid,
      language: (c.body && c.body.language) || "sw", body: t.body || "", samples: (c.body && c.body.variables) || {},
      buttons: Array.isArray(t.actions) ? t.actions.map((a) => ({ title: a.title, id: a.id })) : [],
      has_media: !!types["twilio/media"], status: "unknown", is_active: true, submitted_by_name: "set up before this screen",
    })
  }
}

// Meta needs a sample of the attached file. Use the newest invoice PDF that exists, signed for 30 days.
async function sampleInvoicePdfUrl() {
  const { data: refs } = await sb.from("vouchers").select("ref").eq("type", "sales_invoice").eq("status", "posted").order("created_at", { ascending: false }).limit(15)
  for (const r of refs || []) {
    const { data } = await sb.storage.from("receipts").createSignedUrl(`${r.ref}/Ankara-${r.ref}.pdf`, 60 * 60 * 24 * 30)
    if (data && data.signedUrl) return data.signedUrl
  }
  return null
}

// A plain one-page PDF, built by hand (ASCII only, so string length equals byte length).
function plainSamplePdf() {
  const stream = "BT /F1 22 Tf 72 760 Td (Malkia Circle) Tj ET\nBT /F1 13 Tf 72 730 Td (Sample document for template review.) Tj ET\nBT /F1 13 Tf 72 708 Td (The real guide or lesson is attached when the message is sent.) Tj ET"
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  let pdf = "%PDF-1.4\n"
  const offs = []
  objs.forEach((o, i) => { offs.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n` })
  const xref = pdf.length
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  offs.forEach((o) => { pdf += String(o).padStart(10, "0") + " 00000 n \n" })
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(pdf)
}

// The sample for a template with no fixed use: stored once, signed for 30 days.
async function sampleDocumentPdfUrl() {
  const path = "_samples/malkia-document-sample.pdf"
  const up = await sb.storage.from("receipts").upload(path, new Blob([plainSamplePdf()], { type: "application/pdf" }), { upsert: true, contentType: "application/pdf" })
  if (up.error) return null
  const { data } = await sb.storage.from("receipts").createSignedUrl(path, 60 * 60 * 24 * 30)
  return (data && data.signedUrl) || null
}

// A plain sample picture for Meta (teal with a maroon band), built by hand as a PNG.
function crc32(buf) {
  let c, crc = 0xffffffff
  for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c }
  return (crc ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}
async function plainSamplePng() {
  const W = 540, H = 675
  const raw = new Uint8Array(H * (1 + W * 3))
  for (let y = 0; y < H; y++) {
    const band = y > 520 && y < 600
    const o = y * (1 + W * 3)
    for (let x = 0; x < W; x++) { const p = o + 1 + x * 3; raw[p] = band ? 0x7a : 0x85; raw[p + 1] = band ? 0x1f : 0xc2; raw[p + 2] = band ? 0x3d : 0xbe }
  }
  const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer())
  const ihdr = new Uint8Array(13); const dv = new DataView(ihdr.buffer)
  dv.setUint32(0, W); dv.setUint32(4, H); ihdr[8] = 8; ihdr[9] = 2
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const parts = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", z), pngChunk("IEND", new Uint8Array(0))]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0; for (const p of parts) { out.set(p, at); at += p.length }
  return out
}
async function sampleImageUrl() {
  const path = "_samples/malkia-image-sample.png"
  const up = await sb.storage.from("receipts").upload(path, new Blob([await plainSamplePng()], { type: "image/png" }), { upsert: true, contentType: "image/png" })
  if (up.error) return null
  const { data } = await sb.storage.from("receipts").createSignedUrl(path, 60 * 60 * 24 * 30)
  return (data && data.signedUrl) || null
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  if (req.method !== "POST") return json({ error: "POST only" }, 405)
  const who = await caller(req.headers.get("authorization"))
  if (!who || !who.inbox) return json({ error: "You need the WhatsApp Inbox permission to see templates." }, 403)
  let b
  try { b = await req.json() } catch (_e) { return json({ error: "bad json" }, 400) }
  const action = (b && b.action) || "list"

  try {
    if (action === "list") {
      await importExisting()
      const { data: rows, error } = await sb.from("wa_templates").select("*").order("created_at", { ascending: false })
      if (error) return json({ error: error.message }, 500)
      const out = []
      const changedAt = await accountChangedAt()
      for (const r of rows || []) { const x = await refresh(r); out.push({ ...x, needs_resend: needsResend(x, changedAt) }) }
      return json({ ok: true, can_create: who.admin, account_changed_at: changedAt ? new Date(changedAt).toISOString() : null, templates: out })
    }

    if (action === "check") return json({ ok: true, problems: problems(b) })

    if (action === "create") {
      if (!who.admin) return json({ error: "Only an administrator can submit a template to Meta." }, 403)
      const draft = {
        slot: b.slot || null, name: String(b.name || "").trim(), category: String(b.category || "").toUpperCase(),
        body: String(b.body || "").replace(/\r\n/g, "\n").trim(), samples: b.samples || {},
        buttons: (Array.isArray(b.buttons) ? b.buttons : []).map((x, i) => ({ title: String((x && x.title) || "").trim(), id: String((x && x.id) || `b${i + 1}`).replace(/[^a-z0-9_]/gi, "").slice(0, 20) || `b${i + 1}` })),
        attach: ownAttach(b),
      }
      const bad = problems(draft)
      if (bad.length) return json({ error: "The draft does not meet Meta's rules.", problems: bad }, 400)
      const { data: clash } = await sb.from("wa_templates").select("id").eq("name", draft.name).maybeSingle()
      if (clash) return json({ error: `A template named ${draft.name} already exists. Wording cannot be changed after submission, so give the new version a new name (for example add _v2).` }, 409)

      const isPdf = !!draft.slot && PDF_SLOTS[draft.slot] !== undefined
      const own = ownAttach(draft)
      let variables = draft.samples
      let types
      if (isPdf) {
        const fileBlank = String(PDF_SLOTS[draft.slot] + 1)
        const sampleUrl = draft.slot === "statement_pdf" ? await sampleDocumentPdfUrl() : await sampleInvoicePdfUrl()
        if (!sampleUrl) return json({ error: "Could not prepare a sample PDF for Meta." }, 409)
        variables = { ...draft.samples, [fileBlank]: sampleUrl }
        types = { "twilio/media": { body: draft.body, media: [`{{${fileBlank}}}`] } }
      } else if (own) {
        const fileBlank = String(blankNumbers(draft.body).length + 1)
        const sampleUrl = own === "image" ? await sampleImageUrl() : await sampleDocumentPdfUrl()
        if (!sampleUrl) return json({ error: "The sample file for Meta could not be prepared. Nothing was sent. Try again." }, 500)
        variables = { ...draft.samples, [fileBlank]: sampleUrl }
        types = { "twilio/media": { body: draft.body, media: [`{{${fileBlank}}}`] } }
      } else {
        types = draft.buttons.length
          ? { "twilio/quick-reply": { body: draft.body, actions: draft.buttons.map((x) => ({ title: x.title, id: x.id })) } }
          : { "twilio/text": { body: draft.body } }
      }
      const c = await twilio("POST", "https://content.twilio.com/v1/Content", { friendly_name: draft.name, language: "sw", variables, types })
      if (!c.ok || !c.body || !c.body.sid) return json({ error: `The provider refused the template: ${(c.body && c.body.message) || c.status}` }, 502)
      const a = await twilio("POST", `https://content.twilio.com/v1/Content/${c.body.sid}/ApprovalRequests/whatsapp`, { name: draft.name, category: draft.category })

      if (draft.slot) await sb.from("wa_templates").update({ is_active: false }).eq("slot", draft.slot)
      const row = {
        slot: draft.slot, name: draft.name, sid: c.body.sid, category: draft.category, language: "sw", body: draft.body,
        samples: draft.samples, buttons: draft.buttons, has_media: isPdf || !!own, media_kind: isPdf || own === "pdf" ? "pdf" : own === "image" ? "image" : null,
        status: a.ok ? mapStatus(a.body && a.body.status) : "unknown",
        rejection_reason: a.ok ? null : `Submission to Meta failed: ${(a.body && a.body.message) || a.status}`,
        is_active: true, submitted_by: who.id, submitted_by_name: who.name, checked_at: new Date().toISOString(),
      }
      const { data: saved, error: insErr } = await sb.from("wa_templates").insert(row).select("*").maybeSingle()
      if (insErr) return json({ error: `Created at the provider (${c.body.sid}) but not recorded here: ${insErr.message}` }, 500)
      if (draft.slot) {
        await sb.from("system_settings").upsert({ key: `wa_template_${draft.slot}`, value: JSON.stringify({ sid: c.body.sid, name: draft.name }) }, { onConflict: "key" })
      }
      return json({ ok: true, submitted: a.ok, template: saved })
    }

    if (action === "resubmit") {
      if (!who.admin) return json({ error: "Only an administrator can send a template to Meta." }, 403)
      const { data: row, error: rowErr } = await sb.from("wa_templates").select("*").eq("id", String(b.id || "")).maybeSingle()
      if (rowErr) return json({ error: rowErr.message }, 500)
      if (!row) return json({ error: "That template was not found." }, 404)
      if (!row.is_active || !row.sid) return json({ error: "Only a template that is in use can be sent again." }, 409)
      if (String(row.category || "").toUpperCase() === "AUTHENTICATION" || row.slot === "login_code") return json({ error: "The login-code message is sent to Meta with its own button at the top of this page." }, 409)
      const changedAt = await accountChangedAt()
      if (!needsResend(row, changedAt)) return json({ error: "This template has already been sent to Meta on the current account. Use Check with Meta to see its decision." }, 409)

      // Copy the wording exactly as the provider holds it, so the copy cannot drift from the original.
      const src = await twilio("GET", `https://content.twilio.com/v1/Content/${row.sid}`)
      if (!src.ok || !src.body || !src.body.types) return json({ error: `The provider could not return the existing template: ${(src.body && src.body.message) || src.status}` }, 502)
      const types = JSON.parse(JSON.stringify(src.body.types))
      const variables = { ...(src.body.variables || {}) }
      // Optional edits. The copy is a new template at Meta, so its wording may change; the blanks may not.
      const typeKeys = Object.keys(types).filter((k) => types[k] && typeof types[k].body === "string")
      if (!typeKeys.length) return json({ error: "The existing template has no wording the provider can return, so it cannot be sent again from here." }, 409)
      const oldBody = String(types[typeKeys[0]].body)
      const oldBlanks = blankNumbers(oldBody)
      const oldActions = (types["twilio/quick-reply"] && Array.isArray(types["twilio/quick-reply"].actions)) ? types["twilio/quick-reply"].actions : []
      const newBody = typeof b.body === "string" ? b.body.replace(/\r\n/g, "\n").trim() : oldBody
      const newTitles = Array.isArray(b.buttons) ? b.buttons.map((x) => String((x && x.title) || "").trim()) : oldActions.map((x) => String(x.title || ""))
      const bad = []
      // Wording rules apply only to changed wording; what Meta approved before goes through as it is.
      if (newBody !== oldBody) {
        if (newBody.trim().length < 10) bad.push("The message is too short.")
        if (newBody.length > 1024) bad.push(`The message is ${newBody.length} characters; the limit is 1,024.`)
        if (/\n\n\n/.test(newBody)) bad.push("Use at most one blank line between paragraphs.")
        if (/\{\{[^}]*\}\}\s*\{\{/.test(newBody)) bad.push("Two blanks cannot sit next to each other; put words between them.")
        if (/^\s*\{\{/.test(newBody)) bad.push("The message cannot start with a blank.")
        if (/\}\}\s*$/.test(newBody)) bad.push("The message cannot end with a blank.")
        if (/\{\{(?!\s*\d+\s*\}\})/.test(newBody)) bad.push("A blank must be written as a number in double braces, like {{1}}.")
      }
      const newBlanks = blankNumbers(newBody)
      if (newBlanks.join(",") !== oldBlanks.join(",")) bad.push(`Keep the same blanks: ${oldBlanks.map((n) => `{{${n}}}`).join(", ") || "none"}. The system fills them in by position, so none can be added or removed (found ${newBlanks.map((n) => `{{${n}}}`).join(", ") || "none"}).`)
      const order = (t) => [...String(t).matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1])).filter((n, i, a) => a.indexOf(n) === i).join(",")
      if (!bad.length && order(newBody) !== order(oldBody)) bad.push("Keep the blanks in the same order as before.")
      if (newTitles.length !== oldActions.length) bad.push(`This message has ${oldActions.length} button${oldActions.length === 1 ? "" : "s"}; the labels can change but none can be added or removed.`)
      const seenT = new Set()
      newTitles.forEach((t, i) => {
        if (!t) bad.push(`Button ${i + 1} has no label.`)
        if (t.length > 20) bad.push(`Button "${t}" is ${t.length} characters; the limit is 20.`)
        if (seenT.has(t.toLowerCase())) bad.push(`Two buttons have the same label "${t}".`)
        seenT.add(t.toLowerCase())
      })
      const newSamples = (b.samples && typeof b.samples === "object") ? b.samples : {}
      oldBlanks.forEach((n) => {
        const given = newSamples[String(n)]
        if (given !== undefined) { if (!String(given).trim()) bad.push(`Give an example for blank {{${n}}}; Meta requires one.`); else variables[String(n)] = String(given).trim() }
        else if (!String(variables[String(n)] || "").trim()) bad.push(`Give an example for blank {{${n}}}; Meta requires one.`)
      })
      if (bad.length) return json({ error: "The edited message cannot be sent yet.", problems: [...new Set(bad)] }, 400)
      typeKeys.forEach((k) => { types[k].body = newBody })
      if (oldActions.length) types["twilio/quick-reply"].actions = oldActions.map((x, i) => ({ ...x, title: newTitles[i] }))
      const edited = newBody !== oldBody || oldActions.some((x, i) => String(x.title || "") !== newTitles[i])
      // A template that carries a file needs a sample file Meta can open. The stored link may have expired, so give a fresh one.
      const media = types["twilio/media"] && Array.isArray(types["twilio/media"].media) ? String(types["twilio/media"].media[0] || "") : ""
      const fileBlank = (media.match(/^\{\{\s*(\d+)\s*\}\}$/) || [])[1]
      if (fileBlank) {
        const sampleUrl = row.media_kind === "image" ? await sampleImageUrl()
          : row.slot && row.slot !== "statement_pdf" ? ((await sampleInvoicePdfUrl()) || (await sampleDocumentPdfUrl())) : await sampleDocumentPdfUrl()
        if (!sampleUrl) return json({ error: "The sample file for Meta could not be prepared. Nothing was sent. Try again." }, 500)
        variables[fileBlank] = sampleUrl
      }
      const category = ["MARKETING", "UTILITY"].includes(String(row.category || "").toUpperCase()) ? String(row.category).toUpperCase() : "UTILITY"

      const c = await twilio("POST", "https://content.twilio.com/v1/Content", { friendly_name: row.name, language: src.body.language || row.language || "sw", variables, types })
      if (!c.ok || !c.body || !c.body.sid) return json({ error: `The provider refused the copy: ${(c.body && c.body.message) || c.status}. Nothing was changed.` }, 502)
      // Same name first. If the provider says the name is taken, one more try with _b added (only Meta sees that name).
      let metaName = row.name
      let a = await twilio("POST", `https://content.twilio.com/v1/Content/${c.body.sid}/ApprovalRequests/whatsapp`, { name: metaName, category })
      let firstRefusal = ""
      if (!a.ok) {
        firstRefusal = String((a.body && a.body.message) || a.status)
        metaName = `${row.name}_b`
        a = await twilio("POST", `https://content.twilio.com/v1/Content/${c.body.sid}/ApprovalRequests/whatsapp`, { name: metaName, category })
      }
      if (!a.ok) {
        await twilio("DELETE", `https://content.twilio.com/v1/Content/${c.body.sid}`)
        return json({ error: `Meta did not accept the submission: ${firstRefusal}. Second try as ${metaName}: ${(a.body && a.body.message) || a.status}. Nothing was changed.` }, 502)
      }

      const now = new Date().toISOString()
      const bodySamples = {}
      oldBlanks.forEach((n) => { bodySamples[String(n)] = variables[String(n)] })
      const patch = { body: newBody, samples: bodySamples, buttons: oldActions.map((x, i) => ({ title: newTitles[i], id: x.id })), sid: c.body.sid, previous_sid: row.sid, meta_name: metaName === row.name ? null : metaName, resubmitted_at: now, status: mapStatus(a.body && a.body.status), rejection_reason: null, checked_at: now }
      const { data: saved, error: upErr } = await sb.from("wa_templates").update(patch).eq("id", row.id).select("*").maybeSingle()
      if (upErr) return json({ error: `Sent to Meta as ${c.body.sid} but not recorded here: ${upErr.message}` }, 500)
      // The senders for receipts, invoices, payslips and the waiting list read the id from this setting. Keep its other fields.
      if (row.slot) {
        const key = `wa_template_${row.slot}`
        const { data: cur } = await sb.from("system_settings").select("value").eq("key", key).maybeSingle()
        let v = {}
        try { v = cur && cur.value ? (typeof cur.value === "string" ? JSON.parse(cur.value) : cur.value) : {} } catch (_e) { v = {} }
        // Only move the setting if it still points at this template (a newer one may have replaced it).
        if (!v.sid || v.sid === row.sid) {
          const { error: setErr } = await sb.from("system_settings").upsert({ key, value: JSON.stringify({ ...v, sid: c.body.sid, name: row.name }) }, { onConflict: "key" })
          if (setErr) return json({ error: `Sent to Meta and recorded, but the setting ${key} was not updated: ${setErr.message}` }, 500)
        }
      }
      return json({ ok: true, submitted: true, edited, meta_name: metaName, template: { ...saved, needs_resend: false } })
    }

    return json({ error: `unknown action ${action}` }, 400)
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500)
  }
})
