import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"

const supabaseUrl = Deno.env.get("SUPABASE_URL")!
const sb = createClient(supabaseUrl, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!)
const media = sb.storage.from("wa-media")
const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, content-type",
}
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "content-type": "application/json" } })
}

const fileTypes: Record<string, { mime: string; label: string; maxMb: number }> = {
  jpg: { mime: "image/jpeg", label: "Photo", maxMb: 5 },
  jpeg: { mime: "image/jpeg", label: "Photo", maxMb: 5 },
  png: { mime: "image/png", label: "Photo", maxMb: 5 },
  pdf: { mime: "application/pdf", label: "Document", maxMb: 16 },
  ogg: { mime: "audio/ogg", label: "Voice note", maxMb: 16 },
  opus: { mime: "audio/ogg", label: "Voice note", maxMb: 16 },
  mp3: { mime: "audio/mpeg", label: "Voice note", maxMb: 16 },
  mp4: { mime: "video/mp4", label: "Video", maxMb: 16 },
}
const purposes = new Set(["support", "order", "receipt", "tip", "system", "marketing"])

async function matchesType(file: File, mime: string) {
  const bytes = new Uint8Array(await file.slice(0, 512).arrayBuffer())
  const prefix = (offset: number, value: string) =>
    Array.from(value).every((char, index) => bytes[offset + index] === char.charCodeAt(0))
  switch (mime) {
    case "image/jpeg": return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
    case "image/png": return bytes[0] === 0x89 && prefix(1, "PNG\r\n\x1a\n")
    case "application/pdf": return prefix(0, "%PDF-")
    case "audio/ogg": return prefix(0, "OggS") && prefix(28, "OpusHead") && bytes[26] === 1
    case "audio/mpeg": return prefix(0, "ID3") || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)
    case "video/mp4": return prefix(4, "ftyp")
    default: return false
  }
}

async function removeUpload(path: string) {
  const { error } = await media.remove([path])
  if (error) console.error("Could not remove unsent WhatsApp attachment", path, error.message)
}

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors })
  if (req.method !== "POST") return json({ error: "POST only." }, 405)

  const authorization = req.headers.get("authorization")
  if (!authorization?.startsWith("Bearer ")) {
    return json({ error: "WhatsApp Inbox access is required." }, 403)
  }
  const caller = createClient(supabaseUrl, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data: inboxAllowed, error: inboxError } = await caller.rpc("wa_inbox_allowed")
  if (inboxError || inboxAllowed !== true) {
    return json({ error: "WhatsApp Inbox access is required." }, 403)
  }

  let form: FormData
  try { form = await req.formData() } catch { return json({ error: "Invalid attachment upload." }, 400) }

  const phone = form.get("phone")
  const purpose = form.get("purpose")
  const body = form.get("body")
  const file = form.get("file")
  if (typeof phone !== "string" || !/^\+[1-9]\d{6,14}$/.test(phone) ||
      typeof purpose !== "string" || !purposes.has(purpose) || typeof body !== "string") {
    return json({ error: "Invalid WhatsApp reply." }, 400)
  }

  if (!(file instanceof File) || !file.size || form.getAll("file").length !== 1) {
    return json({ error: "Choose one non-empty attachment." }, 400)
  }
  const ext = file.name.split(".").pop()?.toLowerCase() || ""
  const type = Object.hasOwn(fileTypes, ext) ? fileTypes[ext] : undefined
  if (!type || !await matchesType(file, type.mime)) {
    return json({ error: "Choose a JPG, PNG, PDF, MP3, Ogg Opus, or MP4 file." }, 400)
  }
  if (file.size > type.maxMb * 1_000_000) {
    return json({ error: `This attachment exceeds the ${type.maxMb} MB limit.` }, 413)
  }
  if (body.length > 1024 || (body && type.label !== "Photo")) {
    return json({ error: "Only photos support captions. Send other text as a separate reply." }, 400)
  }

  const [privacy, staff] = await Promise.all([
    caller.rpc("wa_message_is_private", { p_phone: phone, p_direction: "out", p_purpose: purpose }),
    caller.rpc("wa_staff_chats_allowed"),
  ])
  if (privacy.error || staff.error || typeof privacy.data !== "boolean" || typeof staff.data !== "boolean") {
    return json({ error: "Could not verify access to this conversation." }, 503)
  }
  if (privacy.data && !staff.data) return json({ error: "Staff chat access is required." }, 403)

  const path = `outbound/${crypto.randomUUID()}/attachment.${ext}`
  const { error: uploadError } = await media.upload(path, file, { contentType: type.mime, upsert: false })
  if (uploadError) return json({ error: "Could not upload the attachment." }, 502)
  const { data: link, error: signError } = await media.createSignedUrl(path, 3600)
  if (signError || !link?.signedUrl) {
    await removeUpload(path)
    return json({ error: "Could not prepare the attachment for WhatsApp." }, 502)
  }

  // The existing sender enforces consent and the reply window, logs the message,
  // and registers the delivery callback. Forward the caller's JWT and never retry a send.
  let response: Response
  try {
    response = await fetch(`${supabaseUrl}/functions/v1/wa-send`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify({ phone, purpose, body, media_url: link.signedUrl, source: "malkiaos" }),
    })
  } catch {
    return json({ error: "Could not confirm the send. Check the conversation before trying again." }, 504)
  }
  const result = await response.json().catch(() => null)
  if (!response.ok) {
    // wa-send returns an explicit error on a rejected send. Retain the file if the
    // response was ambiguous because the provider may still be fetching it.
    if (typeof result?.error === "string" && (response.status < 500 || response.status === 502)) {
      await removeUpload(path)
      return json({ error: result.error }, response.status)
    }
    return json({ error: "Could not confirm the send. Check the conversation before trying again." }, 504)
  }
  if (result?.ok !== true || typeof result.id !== "string") {
    return json({ error: "Could not confirm the send. Check the conversation before trying again." }, 504)
  }

  const { error: logError } = await sb.from("wa_messages").update({
    body: body || `[${type.label}]`,
    media_type: type.mime,
    media_path: path,
    media_status: "stored",
  }).eq("id", result.id).eq("direction", "out").select("id").single()
  if (logError) {
    console.error("WhatsApp attachment sent but history update failed", result.id, logError.message)
    return json({ ok: true, warning: "WhatsApp accepted the attachment, but its preview could not be saved in this conversation." })
  }
  return json({ ok: true })
})
