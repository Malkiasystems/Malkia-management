// wa-send v11: v10 plus the right wording for each kind of invoice.
// Until now every invoice said "pay before <date>", which is wrong for a
// dealer who pays on delivery or who has already paid. For purpose "invoice"
// the sender now looks at the invoice and chooses:
//   credit, nothing paid      -> the existing template (unchanged, incl. the v10 3<->4 swap)
//   pays on delivery, or paid -> thank-you message, no payment instruction
//   part paid                 -> amount paid and the balance, with when it is due
// Fail safe: if the invoice cannot be read, or the new template is not yet
// approved by Meta, the invoice goes out exactly as it did in v10.
// Everything else (receipts, replies, explicit templates, gates) is untouched.
import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!)

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, x-internal-key",
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json" } })

function e164(raw: string): string | null {
  const d = (raw || "").replace(/[^\d+]/g, "")
  if (/^\+[1-9]\d{6,14}$/.test(d)) return d
  const n = d.replace(/^\+/, "")
  if (/^0\d{9}$/.test(n)) return "+255" + n.slice(1)
  if (/^255\d{9}$/.test(n)) return "+" + n
  if (/^[67]\d{8}$/.test(n)) return "+255" + n
  if (/^2550\d{9}$/.test(n)) return "+255" + n.slice(4)
  return null
}

// every storage format a cashier might have used for this same number
function phoneVariants(p: string): string[] {
  const local = p.slice(4) // 9 digits after +255
  return [p, p.slice(1), "0" + local, local, "255" + local, "+255 " + local, "0" + local.slice(0, 3) + " " + local.slice(3)]
}

async function isStaff(authHeader: string | null): Promise<boolean> {
  if (!authHeader?.startsWith("Bearer ")) return false
  const { data } = await sb.auth.getUser(authHeader.slice(7))
  const u = data?.user
  if (!u) return false
  const { data: byId } = await sb.from("users").select("id").eq("id", u.id).eq("is_active", true).maybeSingle()
  if (byId) return true
  if (!u.email) return false
  const { data: byEmail } = await sb.from("users").select("id").ilike("email", u.email).eq("is_active", true).maybeSingle()
  return !!byEmail
}

const TPL_KEYS = ["wa_template_receipt_pdf", "wa_template_receipt_text", "wa_template_invoice_pdf"]

async function resolveTemplateSid(key: string): Promise<string | null> {
  if (!TPL_KEYS.includes(key)) return null
  const { data } = await sb.from("system_settings").select("value").eq("key", key).maybeSingle()
  if (!data?.value) return null
  const v = typeof data.value === "string" ? JSON.parse(data.value) : data.value
  return v?.sid || null
}

async function windowOpen(phone: string): Promise<boolean> {
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
  const { data } = await sb.from("wa_messages").select("id").eq("phone", phone).eq("direction", "in").gte("created_at", since).limit(1)
  return !!(data && data.length)
}

// ── v11: which invoice message fits this invoice ──
const INVOICE_TAIL = "Hifadhi invoice hii kwa kumbukumbu zako. Asante kwa kuwa mshirika wa Malkia."
type InvoiceVariant = { kind: "credit" } | { kind: "thanks" | "part"; key: string; caption: string; vars: Record<string, string> }

async function invoiceVariant(ref: string, mediaUrl: string): Promise<InvoiceVariant | null> {
  if (!ref) return null
  const { data: v, error: vErr } = await sb.from("vouchers").select("ref, type, total_amount, payment_terms, due_date").eq("ref", ref).maybeSingle()
  if (vErr || !v || v.type !== "sales_invoice") return null
  const total = Number(v.total_amount || 0)
  if (!(total > 0)) return null
  const { data: led } = await sb.from("customer_ledger_entries").select("amount, remaining_amount").eq("document_ref", ref).eq("document_type", "invoice").limit(1).maybeSingle()
  const remaining = led ? Number(led.remaining_amount ?? total) : total
  const paid = Math.max(0, total - remaining)
  const fmt = (n: number) => Math.round(n).toLocaleString("en-US")
  const onDelivery = ["COD", "POD", "CASH"].includes(String(v.payment_terms || "").trim().toUpperCase())
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v.due_date || ""))
  const due = m ? `${m[3]}/${m[2]}/${m[1]}` : ""
  if (remaining <= 0.5 || (paid <= 0.5 && onDelivery)) {
    return { kind: "thanks", key: "wa_template_invoice_thanks_pdf",
      caption: `Invoice yako ${ref} \u00b7 Jumla TZS ${fmt(total)}. ${INVOICE_TAIL}`,
      vars: { "1": ref, "2": fmt(total), "3": mediaUrl } }
  }
  if (paid > 0.5) {
    const phrase = !onDelivery && due ? `kabla ya ${due}` : "wakati wa kupokea mzigo"
    return { kind: "part", key: "wa_template_invoice_part_pdf",
      caption: `Invoice yako ${ref} \u00b7 Jumla TZS ${fmt(total)} \u00b7 Umelipa TZS ${fmt(paid)}. Salio TZS ${fmt(remaining)} lilipwe ${phrase}. ${INVOICE_TAIL}`,
      vars: { "1": ref, "2": fmt(total), "3": fmt(paid), "4": fmt(remaining), "5": phrase, "6": mediaUrl } }
  }
  return { kind: "credit" }
}

// a template created in the app counts only once Meta has approved it
async function approvedTemplateSid(key: string): Promise<string | null> {
  const { data } = await sb.from("system_settings").select("value").eq("key", key).maybeSingle()
  if (!data?.value) return null
  const v = typeof data.value === "string" ? JSON.parse(data.value) : data.value
  if (!v?.sid) return null
  const { data: reg } = await sb.from("wa_templates").select("status").eq("sid", v.sid).maybeSingle()
  return reg?.status === "approved" ? v.sid : null
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  if (req.method !== "POST") return json({ error: "POST only" }, 405)
  const internalKey = Deno.env.get("WA_INTERNAL_KEY") || ""
  const okKey = internalKey && req.headers.get("x-internal-key") === internalKey
  const okStaff = okKey ? true : await isStaff(req.headers.get("authorization"))
  if (!okKey && !okStaff) return json({ error: "unauthorized" }, 401)

  let b: any
  try { b = await req.json() } catch { return json({ error: "bad json" }, 400) }
  const phone = e164(b.phone)
  const purpose = String(b.purpose || "support")
  if (!phone) return json({ error: "invalid phone" }, 400)
  if (!b.body && !b.content_sid && !b.media_url && !b.tpl) return json({ error: "body, media_url, content_sid or tpl required" }, 400)

  // ── NO-CONTACT GATE: the customer said no, so the answer is no ──
  const { data: refused, error: ncErr } = await sb.from("customers")
    .select("id").eq("no_contact", true).in("whatsapp", phoneVariants(phone)).limit(1)
  if (ncErr) return json({ error: `db read failed: ${ncErr.message}` }, 500)
  if (refused && refused.length) {
    await sb.from("wa_messages").insert({ phone, direction: "out", purpose, body: "[blocked: no_contact]", status: "failed", error: "customer declined contact (no_contact)" })
    return json({ error: "mteja amekataa mawasiliano (no_contact)" }, 403)
  }

  const { data: contact, error: cErr } = await sb.from("wa_contacts").select("consent_marketing").eq("phone", phone).maybeSingle()
  if (cErr) return json({ error: `db read failed: ${cErr.message}` }, 500)
  if (purpose === "marketing" && !contact?.consent_marketing) {
    return json({ error: "no marketing consent for this contact" }, 403)
  }

  const { error: upErr } = await sb.from("wa_contacts").upsert({ phone, name: b.name || undefined, first_source: contact ? undefined : (b.source || "malkiaos") }, { onConflict: "phone", ignoreDuplicates: false })
  if (upErr) return json({ error: `contact write failed: ${upErr.message}` }, 500)

  // ── ROUTE DECISION ──
  let mode: "freeform" | "template" = "freeform"
  let contentSid: string | null = b.content_sid || null
  let contentVars: Record<string, string> | null = b.variables || null
  let bodyText: string | null = b.body || null   // v11: the wording actually sent and logged

  if (contentSid) {
    mode = "template"
  } else {
    // v11: for an invoice, work out which message fits it. Any failure means "as before".
    let iv: InvoiceVariant | null = null
    if (purpose === "invoice" && String(b.tpl?.key || "") === "wa_template_invoice_pdf") {
      try {
        iv = await invoiceVariant(String(b.tpl?.vars?.["1"] || ""), String(b.tpl?.vars?.["3"] || b.media_url || ""))
      } catch (_e) { iv = null }
    }
    const open = !(okKey && b.required_template_sid) && await windowOpen(phone)
    if (open) {
      mode = "freeform"
      if (iv && iv.kind !== "credit") bodyText = iv.caption
    } else if (b.tpl?.key) {
      let altSid: string | null = null
      if (iv && iv.kind !== "credit") {
        try { altSid = await approvedTemplateSid(iv.key) } catch (_e) { altSid = null }
      }
      if (altSid && iv && iv.kind !== "credit") {
        mode = "template"
        contentSid = altSid
        contentVars = iv.vars
        bodyText = iv.caption
      } else {
        const sid2 = await resolveTemplateSid(String(b.tpl.key))
        if (!sid2) {
          await sb.from("wa_messages").insert({ phone, direction: "out", purpose, body: b.body || "[blocked]", status: "failed", error: `window closed; template ${b.tpl.key} not found` })
          return json({ error: `window closed and template ${b.tpl.key} not found` }, 409)
        }
        mode = "template"
        contentSid = sid2
        contentVars = b.tpl.vars || null
        // template-shape adapter: malkia_invoice_pdf_sw2 wants 3=due, 4=url;
        // wa-receipt sends 3=url, 4=due. Swap for this key only.
        if (String(b.tpl.key) === "wa_template_invoice_pdf" && contentVars && contentVars["3"] && contentVars["4"]) {
          contentVars = { ...contentVars, "3": contentVars["4"], "4": contentVars["3"] }
        }
      }
    } else {
      await sb.from("wa_messages").insert({ phone, direction: "out", purpose, body: b.body || (b.media_url ? "[pdf/media]" : "[blocked]"), status: "failed", error: "window closed, no template provided" })
      return json({ error: "24h window closed and no template provided" }, 409)
    }
  }

  if (okKey && b.required_template_sid && contentSid !== b.required_template_sid) {
    return json({ error: "The approved document template changed. Reopen the chooser." }, 409)
  }

  const logBody = mode === "template"
    ? (bodyText ? `[tpl] ${bodyText}` : `[template:${b.tpl?.key || "explicit"}]`)
    : (bodyText || (b.media_url ? "[pdf/media]" : null))
  const { data: msg, error: mErr } = await sb.from("wa_messages").insert({
    phone, direction: "out", purpose, body: logBody, content_sid: contentSid,
  }).select("id").single()
  if (mErr || !msg) return json({ error: `message log failed: ${mErr?.message || "no id"}` }, 500)

  const sid = Deno.env.get("TWILIO_ACCOUNT_SID")!, tok = Deno.env.get("TWILIO_AUTH_TOKEN")!
  const from = Deno.env.get("TWILIO_WA_FROM")!
  const cb = Deno.env.get("WA_STATUS_CALLBACK_URL") || ""
  const form = new URLSearchParams({ From: `whatsapp:${from}`, To: `whatsapp:${phone}` })
  if (mode === "template" && contentSid) {
    form.set("ContentSid", contentSid)
    if (contentVars) form.set("ContentVariables", JSON.stringify(contentVars))
  } else {
    if (bodyText) form.set("Body", String(bodyText))
    if (b.media_url) form.set("MediaUrl", String(b.media_url))
  }
  if (cb) form.set("StatusCallback", cb)

  const tw = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: { Authorization: "Basic " + btoa(`${sid}:${tok}`), "content-type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  })
  const tj = await tw.json().catch(() => ({}))
  if (!tw.ok) {
    await sb.from("wa_messages").update({ status: "failed", error: tj?.message || `twilio ${tw.status}` }).eq("id", msg.id)
    return json({ error: tj?.message || "twilio error", code: tj?.code }, 502)
  }
  await sb.from("wa_messages").update({ twilio_sid: tj.sid, status: "sent" }).eq("id", msg.id)
  await sb.from("wa_contacts").update({ last_outbound_at: new Date().toISOString() }).eq("phone", phone)
  return json({ ok: true, id: msg.id, twilio_sid: tj.sid, mode })
})
