// @ts-nocheck
// wa-broadcast v1: send one approved WhatsApp template to many customers.
//
// Every message still goes through wa-send, the single outbound gate, so its
// rules apply to each person: a marketing template is refused for anyone
// without recorded consent, and nothing is sent to a customer marked
// no-contact. This function only prepares the list, feeds the gate in small
// batches and records what happened to each person.
//
// POST { action }                 WhatsApp Inbox permission to look, administrator to act.
//   templates                     approved templates that can be broadcast
//   audience  { kind }            wholesale | retail | circle: who could receive, with consent shown
//   upload    { name, type, data } administrator. The image or PDF for a template that carries one (base64)
//   test      { template_id, variables, name_blank, media_path, phone, name }
//                                 administrator. One message to one number, to see it before sending
//   create    { template_id, title, audience, variables, name_blank, media_path, recipients[] }
//                                 administrator. Records the send and its list; nothing goes out yet
//   run       { id }              administrator. Sends the next few; call again until finished
//   stop      { id }              administrator. Skips everyone still waiting
//   list / detail { id }          past sends and what happened to each person
//   set_consent { phones[], note } administrator. Records marketing consent for the chosen people
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"

const sb = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } })

const BATCH = 12            // messages per "run" call, so one call always finishes in time
const MAX_RECIPIENTS = 3000
const BUCKET = "wa-media"

async function caller(authHeader) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null
  const { data } = await sb.auth.getUser(authHeader.slice(7))
  const u = data && data.user
  if (!u) return null
  const cols = "id, is_active, full_name, permissions"
  let { data: row } = await sb.from("users").select(cols).eq("id", u.id).maybeSingle()
  if (!row && u.email) { const r2 = await sb.from("users").select(cols).ilike("email", u.email.replace(/[\\%_]/g, (c) => "\\" + c)).maybeSingle(); row = r2.data }
  if (!row || !row.is_active) return null
  const perms = Array.isArray(row.permissions) ? row.permissions : []
  return { id: row.id, name: row.full_name, admin: perms.length >= 40, inbox: perms.length >= 40 || perms.includes("crm.inbox") }
}

function e164(raw) {
  const d = String(raw || "").replace(/[^\d+]/g, "")
  if (/^\+[1-9]\d{6,14}$/.test(d)) return d
  const n = d.replace(/^\+/, "")
  if (/^0\d{9}$/.test(n)) return "+255" + n.slice(1)
  if (/^255\d{9}$/.test(n)) return "+" + n
  if (/^[67]\d{8}$/.test(n)) return "+255" + n
  if (/^2550\d{9}$/.test(n)) return "+255" + n.slice(4)
  return null
}
const clean = (s, max) => String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, max)
const firstName = (s) => clean(s, 60).split(" ")[0] || ""
const blankNumbers = (body) => [...new Set([...String(body || "").matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => Number(m[1])))].sort((a, b) => a - b)
const fill = (body, vars) => String(body || "").replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, n) => vars[n] == null ? "" : String(vars[n]))

// PostgREST returns at most 1,000 rows a call; read a whole table in pages.
async function allRows(build) {
  const out = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999)
    if (error) throw new Error(error.message)
    out.push(...(data || []))
    if (!data || data.length < 1000) return out
  }
}

// A template can be broadcast when Meta has approved it, it is in use, and it
// is not tied to a document (receipts, invoices, payslips) or to a login code.
async function broadcastable(id) {
  let q = sb.from("wa_templates").select("id, name, sid, category, body, samples, buttons, has_media, media_kind, status, slot, is_active")
    .eq("is_active", true).eq("status", "approved").is("slot", null).in("category", ["MARKETING", "UTILITY"])
  if (id) q = q.eq("id", id)
  const { data, error } = await q.order("created_at", { ascending: false })
  if (error) throw new Error(error.message)
  return data || []
}

// The words for every blank of one message. The name blank is the person's own name.
function varsFor(tpl, shared, nameBlank, personName, fallbackName, mediaUrl) {
  const vars = {}
  const blanks = blankNumbers(tpl.body)
  for (const n of blanks) vars[String(n)] = clean(shared && shared[String(n)], 600)
  if (nameBlank) vars[String(nameBlank)] = clean(personName, 60) || fallbackName
  if (tpl.has_media) vars[String(blanks.length + 1)] = mediaUrl
  return vars
}
function problemsWith(tpl, shared, nameBlank, mediaPath) {
  const out = []
  for (const n of blankNumbers(tpl.body)) {
    if (String(n) === String(nameBlank || "")) continue
    if (!clean(shared && shared[String(n)], 600)) out.push(`Fill in blank {{${n}}}.`)
  }
  if (tpl.has_media && !mediaPath) out.push(`This message carries ${tpl.media_kind === "image" ? "an image" : "a PDF"}. Attach it first.`)
  if (mediaPath && !String(mediaPath).startsWith("broadcast/")) out.push("The attached file is not one uploaded from this page.")
  return out
}
async function signedMedia(path) {
  if (!path) return ""
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(path, 60 * 60 * 24 * 2)
  if (error || !data || !data.signedUrl) throw new Error(`The attached file could not be opened: ${(error && error.message) || "no link"}`)
  return data.signedUrl
}

// One message through the single outbound gate. Returns { ok, id } or { error, status }.
async function sendOne(tpl, phone, name, vars) {
  const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/wa-send`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-internal-key": Deno.env.get("WA_INTERNAL_KEY") || "" },
    body: JSON.stringify({
      phone, name: name || undefined, source: "broadcast",
      purpose: tpl.category === "MARKETING" ? "marketing" : "system",
      body: fill(tpl.body, vars), content_sid: tpl.sid, variables: vars,
    }),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) return { error: String((j && j.error) || `wa-send ${r.status}`).slice(0, 300), status: r.status }
  return { ok: true, id: j.id || null }
}

async function counts(id) {
  const rows = await allRows(() => sb.from("wa_broadcast_recipients").select("status, wa_message_id").eq("broadcast_id", id).order("id"))
  const c = { total: rows.length, queued: 0, sent: 0, skipped: 0, failed: 0, delivered: 0, read: 0, bounced: 0 }
  for (const r of rows) c[r.status] = (c[r.status] || 0) + 1
  const ids = rows.map((r) => r.wa_message_id).filter(Boolean)
  for (let i = 0; i < ids.length; i += 200) {
    const { data } = await sb.from("wa_messages").select("status").in("id", ids.slice(i, i + 200))
    for (const m of data || []) {
      if (m.status === "read") { c.read++; c.delivered++ }
      else if (m.status === "delivered") c.delivered++
      else if (m.status === "failed" || m.status === "undelivered") c.bounced++
    }
  }
  return c
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  if (req.method !== "POST") return json({ error: "POST only" }, 405)
  const who = await caller(req.headers.get("authorization"))
  if (!who || !who.inbox) return json({ error: "You need the WhatsApp Inbox permission to open broadcasts." }, 403)
  let b
  try { b = await req.json() } catch (_e) { return json({ error: "bad json" }, 400) }
  const action = String((b && b.action) || "list")
  const adminOnly = ["upload", "test", "create", "run", "stop", "set_consent"]
  if (adminOnly.includes(action) && !who.admin) return json({ error: "Only an administrator can send a broadcast." }, 403)

  try {
    if (action === "templates") {
      const rows = await broadcastable(null)
      return json({ ok: true, can_send: who.admin, templates: rows.map((t) => ({ id: t.id, name: t.name, category: t.category, body: t.body, samples: t.samples || {}, has_media: !!t.has_media, media_kind: t.media_kind || null })) })
    }

    if (action === "audience") {
      const kind = String(b.kind || "")
      if (!["wholesale", "retail", "circle"].includes(kind)) return json({ error: "Choose wholesale, retail or Circle." }, 400)
      const contacts = await allRows(() => sb.from("wa_contacts").select("phone, name, consent_marketing, circle_user_id").order("phone"))
      const consent = new Map(contacts.map((c) => [c.phone, !!c.consent_marketing]))
      const people = new Map()
      let noNumber = 0
      if (kind === "circle") {
        for (const c of contacts) if (c.circle_user_id) people.set(c.phone, { phone: c.phone, name: clean(c.name, 80), customer_id: null, consent: !!c.consent_marketing, no_contact: false })
      } else {
        const customers = await allRows(() => sb.from("customers").select("id, name, whatsapp, phone, no_contact, is_active, is_hidden")
          .eq("customer_type", kind === "wholesale" ? "wholesale" : "cash").order("id"))
        for (const c of customers) {
          if (c.is_active === false || c.is_hidden === true) continue
          const phone = e164(c.whatsapp) || e164(c.phone)
          if (!phone) { noNumber++; continue }
          if (people.has(phone)) continue
          people.set(phone, { phone, name: clean(c.name, 80), customer_id: c.id, consent: consent.get(phone) === true, no_contact: c.no_contact === true })
        }
      }
      const rows = [...people.values()].sort((x, y) => x.name.localeCompare(y.name))
      return json({ ok: true, kind, people: rows, no_number: noNumber })
    }

    if (action === "upload") {
      const type = String(b.type || "")
      const ext = type === "image/jpeg" ? "jpg" : type === "image/png" ? "png" : type === "application/pdf" ? "pdf" : ""
      if (!ext) return json({ error: "Attach a JPG or PNG image, or a PDF." }, 400)
      let bytes
      try { bytes = Uint8Array.from(atob(String(b.data || "")), (ch) => ch.charCodeAt(0)) } catch (_e) { return json({ error: "The file could not be read." }, 400) }
      const limit = ext === "pdf" ? 10 * 1024 * 1024 : 5 * 1024 * 1024
      if (!bytes.length) return json({ error: "The file is empty." }, 400)
      if (bytes.length > limit) return json({ error: `The file is too large. The limit is ${ext === "pdf" ? "10" : "5"} MB.` }, 400)
      const path = `broadcast/${crypto.randomUUID()}.${ext}`
      const up = await sb.storage.from(BUCKET).upload(path, new Blob([bytes], { type }), { contentType: type })
      if (up.error) return json({ error: `The file was not saved: ${up.error.message}` }, 500)
      return json({ ok: true, path, kind: ext === "pdf" ? "pdf" : "image" })
    }

    if (action === "test" || action === "create") {
      const tpl = (await broadcastable(String(b.template_id || "")))[0]
      if (!tpl) return json({ error: "That template is not approved by Meta, or cannot be broadcast." }, 409)
      const nameBlank = b.name_blank ? String(b.name_blank) : null
      const shared = b.variables || {}
      const bad = problemsWith(tpl, shared, nameBlank, b.media_path)
      if (tpl.has_media && b.media_path) {
        const wantPdf = tpl.media_kind !== "image"
        if (wantPdf !== String(b.media_path).endsWith(".pdf")) bad.push(`This message needs ${wantPdf ? "a PDF" : "an image"}, not ${wantPdf ? "an image" : "a PDF"}.`)
      }
      if (bad.length) return json({ error: "The message is not ready.", problems: bad }, 400)

      if (action === "test") {
        const phone = e164(b.phone)
        if (!phone) return json({ error: "Enter a valid phone number for the test." }, 400)
        const vars = varsFor(tpl, shared, nameBlank, b.name, "Mteja", tpl.has_media ? await signedMedia(b.media_path) : "")
        // A test goes to the one number the administrator typed, as a system message, so it does not need marketing consent.
        const r = await sendOne({ ...tpl, category: "UTILITY" }, phone, clean(b.name, 80), vars)
        if (r.error) return json({ error: `The test was not sent: ${r.error}` }, 502)
        return json({ ok: true, preview: fill(tpl.body, vars) })
      }

      const list = Array.isArray(b.recipients) ? b.recipients : []
      const seen = new Map()
      for (const r of list) {
        const phone = e164(r && r.phone)
        if (phone && !seen.has(phone)) seen.set(phone, { phone, name: clean(r.name, 80) || null, customer_id: r.customer_id || null })
      }
      if (!seen.size) return json({ error: "Choose at least one person with a WhatsApp number." }, 400)
      if (seen.size > MAX_RECIPIENTS) return json({ error: `That is ${seen.size} people; one broadcast can carry at most ${MAX_RECIPIENTS}.` }, 400)
      const { data: running } = await sb.from("wa_broadcasts").select("id, title").eq("status", "sending").limit(1)
      if (running && running.length) return json({ error: `"${running[0].title}" is still sending. Let it finish or stop it first.` }, 409)

      const vars = {}
      for (const n of blankNumbers(tpl.body)) if (String(n) !== String(nameBlank || "")) vars[String(n)] = clean(shared[String(n)], 600)
      const { data: bc, error: bErr } = await sb.from("wa_broadcasts").insert({
        title: clean(b.title, 120) || tpl.name, template_id: tpl.id, template_name: tpl.name, template_sid: tpl.sid, category: tpl.category,
        audience: clean(b.audience, 60) || "selected", variables: vars, name_blank: nameBlank, media_path: b.media_path || null, media_kind: tpl.media_kind || null,
        total: seen.size, created_by: who.id, created_by_name: who.name,
      }).select("id").maybeSingle()
      if (bErr || !bc) return json({ error: `The broadcast was not recorded: ${(bErr && bErr.message) || "no id"}` }, 500)
      const rows = [...seen.values()].map((r) => ({ ...r, broadcast_id: bc.id }))
      for (let i = 0; i < rows.length; i += 500) {
        const { error } = await sb.from("wa_broadcast_recipients").insert(rows.slice(i, i + 500))
        if (error) { await sb.from("wa_broadcasts").delete().eq("id", bc.id); return json({ error: `The list was not recorded, so nothing was sent: ${error.message}` }, 500) }
      }
      return json({ ok: true, id: bc.id, total: seen.size })
    }

    if (action === "run") {
      const { data: bc, error } = await sb.from("wa_broadcasts").select("*").eq("id", String(b.id || "")).maybeSingle()
      if (error) return json({ error: error.message }, 500)
      if (!bc) return json({ error: "That broadcast was not found." }, 404)
      if (bc.status !== "sending") return json({ ok: true, done: true, status: bc.status, counts: await counts(bc.id) })
      const tpl = (await broadcastable(bc.template_id))[0]
      if (!tpl || tpl.sid !== bc.template_sid) {
        await sb.from("wa_broadcast_recipients").update({ status: "skipped", reason: "template no longer approved", done_at: new Date().toISOString() }).eq("broadcast_id", bc.id).eq("status", "queued")
        await sb.from("wa_broadcasts").update({ status: "stopped", finished_at: new Date().toISOString() }).eq("id", bc.id)
        return json({ error: "Meta no longer shows this template as approved, so the rest were not sent." }, 409)
      }
      const mediaUrl = tpl.has_media ? await signedMedia(bc.media_path) : ""
      const { data: batch, error: qErr } = await sb.from("wa_broadcast_recipients").select("id, phone, name")
        .eq("broadcast_id", bc.id).eq("status", "queued").order("id").limit(BATCH)
      if (qErr) return json({ error: qErr.message }, 500)
      const wholesale = bc.audience === "wholesale"
      for (const r of batch || []) {
        // Claim the row first, so two "run" calls at once can never send to the same person twice.
        const now = new Date().toISOString()
        const { data: mine } = await sb.from("wa_broadcast_recipients").update({ status: "failed", reason: "interrupted while sending", done_at: now })
          .eq("id", r.id).eq("status", "queued").select("id")
        if (!mine || !mine.length) continue
        const personName = wholesale ? clean(r.name, 60) : firstName(r.name)
        const vars = varsFor(tpl, bc.variables, bc.name_blank, personName, wholesale ? "Mshirika" : "Mteja", mediaUrl)
        const res = await sendOne(tpl, r.phone, r.name, vars)
        const patch = res.ok
          ? { status: "sent", reason: null, wa_message_id: res.id }
          : res.status === 403
            ? { status: "skipped", reason: /consent/i.test(res.error) ? "no marketing consent" : /no_contact/i.test(res.error) ? "customer asked not to be contacted" : res.error }
            : { status: "failed", reason: res.error }
        await sb.from("wa_broadcast_recipients").update({ ...patch, done_at: new Date().toISOString() }).eq("id", r.id)
      }
      const c = await counts(bc.id)
      if (c.queued === 0) await sb.from("wa_broadcasts").update({ status: "done", finished_at: new Date().toISOString() }).eq("id", bc.id).eq("status", "sending")
      return json({ ok: true, done: c.queued === 0, status: c.queued === 0 ? "done" : "sending", counts: c })
    }

    if (action === "stop") {
      const id = String(b.id || "")
      const now = new Date().toISOString()
      await sb.from("wa_broadcast_recipients").update({ status: "skipped", reason: "stopped before sending", done_at: now }).eq("broadcast_id", id).eq("status", "queued")
      const { error } = await sb.from("wa_broadcasts").update({ status: "stopped", finished_at: now }).eq("id", id).eq("status", "sending")
      if (error) return json({ error: error.message }, 500)
      return json({ ok: true, counts: await counts(id) })
    }

    if (action === "list") {
      const { data, error } = await sb.from("wa_broadcasts").select("id, title, template_name, category, audience, status, total, created_by_name, created_at, finished_at")
        .order("created_at", { ascending: false }).limit(20)
      if (error) return json({ error: error.message }, 500)
      const out = []
      for (const r of data || []) out.push({ ...r, counts: await counts(r.id) })
      return json({ ok: true, can_send: who.admin, broadcasts: out })
    }

    if (action === "detail") {
      const id = String(b.id || "")
      const rows = await allRows(() => sb.from("wa_broadcast_recipients").select("phone, name, status, reason, wa_message_id, done_at").eq("broadcast_id", id).order("id"))
      const ids = rows.map((r) => r.wa_message_id).filter(Boolean)
      const state = new Map()
      for (let i = 0; i < ids.length; i += 200) {
        const { data } = await sb.from("wa_messages").select("id, status, error").in("id", ids.slice(i, i + 200))
        for (const m of data || []) state.set(m.id, m)
      }
      return json({ ok: true, people: rows.map((r) => {
        const m = r.wa_message_id ? state.get(r.wa_message_id) : null
        return { phone: r.phone, name: r.name, status: r.status, reason: r.reason || (m && m.error) || null, delivery: m ? m.status : null }
      }) })
    }

    if (action === "set_consent") {
      const phones = [...new Set((Array.isArray(b.phones) ? b.phones : []).map(e164).filter(Boolean))]
      if (!phones.length) return json({ error: "Choose at least one person." }, 400)
      if (phones.length > MAX_RECIPIENTS) return json({ error: `At most ${MAX_RECIPIENTS} people at a time.` }, 400)
      const note = clean(b.note, 120)
      if (note.length < 5) return json({ error: "Say how these people agreed (for example: wholesale account holders, agreed by phone)." }, 400)
      // Never switch consent back on for someone who typed STOP or ACHA.
      const optedOut = new Set()
      for (let i = 0; i < phones.length; i += 200) {
        const { data, error } = await sb.from("wa_messages").select("phone, body").eq("direction", "in").in("phone", phones.slice(i, i + 200)).or("body.ilike.stop,body.ilike.acha")
        if (error) return json({ error: error.message }, 500)
        for (const m of data || []) optedOut.add(m.phone)
      }
      const ok = phones.filter((p) => !optedOut.has(p))
      const now = new Date().toISOString()
      const source = `broadcast page, ${who.name}: ${note}`
      const names = new Map((Array.isArray(b.people) ? b.people : []).map((p) => [e164(p && p.phone), clean(p && p.name, 80)]))
      let recorded = 0
      for (let i = 0; i < ok.length; i += 200) {
        const chunk = ok.slice(i, i + 200)
        const { data: have, error: hErr } = await sb.from("wa_contacts").select("phone").in("phone", chunk)
        if (hErr) return json({ error: hErr.message }, 500)
        const existing = new Set((have || []).map((r) => r.phone))
        const fresh = chunk.filter((p) => !existing.has(p)).map((p) => ({ phone: p, name: names.get(p) || null, first_source: "malkiaos", consent_marketing: true, consent_at: now, consent_source: source }))
        if (fresh.length) { const { error } = await sb.from("wa_contacts").insert(fresh); if (error) return json({ error: `Consent was recorded for ${recorded} people, then stopped: ${error.message}` }, 500) }
        if (existing.size) {
          const { error } = await sb.from("wa_contacts").update({ consent_marketing: true, consent_at: now, consent_source: source }).in("phone", [...existing])
          if (error) return json({ error: `Consent was recorded for ${recorded} people, then stopped: ${error.message}` }, 500)
        }
        recorded += chunk.length
      }
      return json({ ok: true, recorded, opted_out: optedOut.size })
    }

    return json({ error: `unknown action ${action}` }, 400)
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500)
  }
})
