// CRM > Broadcast: send one approved WhatsApp template to many customers.
//
// The page only prepares the send. Every message goes through the same server
// gate as a single message (wa-send), so its rules hold for each person: a
// marketing template reaches only people with recorded consent, and nobody
// marked "no contact" is messaged. The server sends in small batches; this
// page keeps asking for the next batch and shows what happened to each person.
import { useEffect, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import { waBroadcast } from '../../lib/wa'
import { Icon, circleStyles } from './circleUi'

interface Tpl { id: string; name: string; category: string; body: string; samples: Record<string, string>; has_media: boolean; media_kind: 'pdf' | 'image' | null }
interface Person { phone: string; name: string; customer_id: string | null; consent: boolean; no_contact: boolean }
interface Counts { total: number; queued: number; sent: number; skipped: number; failed: number; delivered: number; read: number; bounced: number }
interface Past { id: string; title: string; template_name: string; category: string; audience: string; status: string; total: number; created_by_name: string | null; created_at: string; counts: Counts }
interface Outcome { phone: string; name: string | null; status: string; reason: string | null; delivery: string | null }
type Kind = 'wholesale' | 'retail' | 'circle'

const { card, muted, h2, btn } = circleStyles
const primary: CSSProperties = { ...btn, background: 'var(--accent)', borderColor: 'var(--accent)', color: '#fff' }
const inp: CSSProperties = { width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border)', background: 'var(--surface)', color: 'var(--text)', fontSize: 13.5 }
const lbl: CSSProperties = { display: 'block', fontSize: 12, fontWeight: 700, color: 'var(--text2)', margin: '12px 0 5px' }
const pill = (bg: string, fg: string): CSSProperties => ({ display: 'inline-block', padding: '2px 8px', borderRadius: 999, fontSize: 11.5, fontWeight: 700, background: bg, color: fg, whiteSpace: 'nowrap' })
const step = (n: number, title: string) => (
  <div style={{ display: 'flex', alignItems: 'center', gap: 9, marginBottom: 6 }}>
    <span style={{ width: 24, height: 24, borderRadius: 999, background: 'var(--accent)', color: '#fff', fontSize: 12.5, fontWeight: 800, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{n}</span>
    <div style={h2}>{title}</div>
  </div>
)

const KINDS: { id: Kind; label: string; icon: string; note: string }[] = [
  { id: 'wholesale', label: 'Wholesale customers', icon: 'bag', note: 'Dealers and shops that buy on invoice.' },
  { id: 'retail', label: 'Retail customers', icon: 'users', note: 'Mothers who bought at the counter or by delivery.' },
  { id: 'circle', label: 'Circle members', icon: 'heart', note: 'Mothers who joined Malkia Circle.' },
]
const blanksIn = (body: string) => [...new Set([...body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map(m => Number(m[1])))].sort((a, b) => a - b)
const fill = (body: string, vars: Record<string, string>) => body.replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, n) => vars[n]?.trim() || `{{${n}}}`)
const when = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const fileAsBase64 = (file: File) => new Promise<string>((resolve, reject) => {
  const r = new FileReader()
  r.onload = () => resolve(String(r.result).split(',')[1] || '')
  r.onerror = () => reject(new Error('The file could not be read.'))
  r.readAsDataURL(file)
})

export default function WaBroadcast() {
  const [tab, setTab] = useState<'new' | 'history'>('new')
  const [templates, setTemplates] = useState<Tpl[]>([])
  const [canSend, setCanSend] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // 1. the message
  const [tplId, setTplId] = useState('')
  const [vars, setVars] = useState<Record<string, string>>({})
  const [nameIsBlank1, setNameIsBlank1] = useState(true)
  const [media, setMedia] = useState<{ path: string; label: string } | null>(null)
  const [uploading, setUploading] = useState(false)
  // 2. the people
  const [kind, setKind] = useState<Kind | ''>('')
  const [people, setPeople] = useState<Person[]>([])
  const [noNumber, setNoNumber] = useState(0)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [search, setSearch] = useState('')
  const [loadingPeople, setLoadingPeople] = useState(false)
  const [consentNote, setConsentNote] = useState('')
  const [askConsent, setAskConsent] = useState(false)
  // 3. sending
  const [testPhone, setTestPhone] = useState('')
  const [busy, setBusy] = useState('')
  const [problems, setProblems] = useState<string[]>([])
  const [run, setRun] = useState<{ id: string; title: string; counts: Counts; done: boolean; stopping: boolean } | null>(null)
  // history
  const [past, setPast] = useState<Past[]>([])
  const [openId, setOpenId] = useState('')
  const [outcomes, setOutcomes] = useState<Outcome[]>([])

  const tpl = templates.find(t => t.id === tplId) || null
  const blanks = useMemo(() => tpl ? blanksIn(tpl.body) : [], [tpl])
  const nameBlank = tpl && nameIsBlank1 && blanks.includes(1) ? '1' : null
  const marketing = tpl?.category === 'MARKETING'

  const say = (ok: string, bad = '') => { setNotice(ok); setError(bad) }

  useEffect(() => {
    (async () => {
      try {
        const r = await waBroadcast({ action: 'templates' })
        setTemplates(r.templates || []); setCanSend(!!r.can_send)
      } catch (e: any) { setError(e?.message || 'Could not load the templates') }
      setLoading(false)
    })()
  }, [])

  const loadHistory = async () => {
    try { const r = await waBroadcast({ action: 'list' }); setPast(r.broadcasts || []) }
    catch (e: any) { setError(e?.message || 'Could not load past broadcasts') }
  }
  useEffect(() => { if (tab === 'history') loadHistory() }, [tab])

  const chooseTemplate = (t: Tpl) => {
    setTplId(t.id); setVars({}); setMedia(null); setProblems([])
    setNameIsBlank1(/habari\s*\{\{\s*1\s*\}\}/i.test(t.body))
  }

  const attach = async (file: File | undefined) => {
    if (!file || !tpl) return
    setUploading(true); say('')
    try {
      const r = await waBroadcast({ action: 'upload', name: file.name, type: file.type, data: await fileAsBase64(file) })
      if ((r.kind === 'pdf') !== (tpl.media_kind !== 'image')) throw new Error(`This message needs ${tpl.media_kind === 'image' ? 'an image (JPG or PNG)' : 'a PDF'}.`)
      setMedia({ path: r.path, label: file.name })
    } catch (e: any) { setError(e?.message || 'The file was not attached') }
    setUploading(false)
  }

  const loadPeople = async (k: Kind) => {
    setKind(k); setLoadingPeople(true); setPeople([]); setPicked(new Set()); setSearch(''); say('')
    try {
      const r = await waBroadcast({ action: 'audience', kind: k })
      setPeople(r.people || []); setNoNumber(r.no_number || 0)
    } catch (e: any) { setError(e?.message || 'Could not load the list') }
    setLoadingPeople(false)
  }

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase()
    return q ? people.filter(p => p.name.toLowerCase().includes(q) || p.phone.includes(q.replace(/\s/g, ''))) : people
  }, [people, search])
  const chosen = useMemo(() => people.filter(p => picked.has(p.phone)), [people, picked])
  const blocked = (p: Person) => p.no_contact ? 'Asked not to be contacted' : marketing && !p.consent ? 'No consent recorded' : ''
  const willReceive = chosen.filter(p => !blocked(p))
  const needConsent = chosen.filter(p => !p.no_contact && !p.consent)

  const toggle = (phone: string) => setPicked(prev => { const n = new Set(prev); n.has(phone) ? n.delete(phone) : n.add(phone); return n })
  const pickShown = (on: boolean) => setPicked(prev => { const n = new Set(prev); shown.forEach(p => on ? n.add(p.phone) : n.delete(p.phone)); return n })

  const recordConsent = async () => {
    setBusy('consent'); say('')
    try {
      const r = await waBroadcast({ action: 'set_consent', phones: needConsent.map(p => p.phone), people: needConsent.map(p => ({ phone: p.phone, name: p.name })), note: consentNote })
      const keep = new Set(picked)
      if (kind) await loadPeople(kind)
      setPicked(keep); setAskConsent(false); setConsentNote('')
      say(`Consent recorded for ${r.recorded} ${r.recorded === 1 ? 'person' : 'people'}.${r.opted_out ? ` ${r.opted_out} had typed STOP or ACHA before, so they were left out.` : ''}`)
    } catch (e: any) { setError(e?.message || 'Consent was not recorded') }
    setBusy('')
  }

  const payload = () => ({ template_id: tplId, variables: vars, name_blank: nameBlank, media_path: media?.path || null })
  const fail = (e: any, fallback: string) => { if (e?.problems?.length) setProblems(e.problems); else setError(e?.message || fallback) }

  const sendTest = async () => {
    setBusy('test'); say(''); setProblems([])
    try {
      await waBroadcast({ action: 'test', ...payload(), phone: testPhone, name: 'Joe' })
      say(`Test sent to ${testPhone}. Check that phone before sending to everyone.`)
    } catch (e: any) { fail(e, 'The test was not sent') }
    setBusy('')
  }

  const drive = async (id: string, title: string) => {
    for (;;) {
      let r: any
      try { r = await waBroadcast({ action: 'run', id }) }
      catch (e: any) { setError(`${e?.message || 'Sending paused'}. Open History to see where it stopped.`); setRun(prev => prev ? { ...prev, done: true } : prev); return }
      setRun(prev => ({ id, title, counts: r.counts, done: !!r.done, stopping: prev?.stopping || false }))
      if (r.done) return
    }
  }

  const send = async () => {
    if (!tpl) return
    const title = `${tpl.name.replace(/^malkia_/, '').replace(/_sw.*$/, '').replace(/_/g, ' ')}: ${vars['2'] || kind}`.slice(0, 110)
    const skipped = chosen.length - willReceive.length
    if (!window.confirm(`Send "${tpl.name}" to ${willReceive.length} ${willReceive.length === 1 ? 'person' : 'people'} on WhatsApp now?${skipped ? `\n\n${skipped} of the ${chosen.length} you chose will be skipped (no consent, or asked not to be contacted).` : ''}\n\nThis cannot be recalled once sent.`)) return
    setBusy('send'); say(''); setProblems([])
    try {
      const r = await waBroadcast({ action: 'create', ...payload(), title, audience: kind, recipients: chosen.map(p => ({ phone: p.phone, name: p.name, customer_id: p.customer_id })) })
      setRun({ id: r.id, title, counts: { total: r.total, queued: r.total, sent: 0, skipped: 0, failed: 0, delivered: 0, read: 0, bounced: 0 }, done: false, stopping: false })
      await drive(r.id, title)
    } catch (e: any) { fail(e, 'The broadcast was not started') }
    setBusy('')
  }

  const stop = async () => {
    if (!run) return
    setRun({ ...run, stopping: true })
    try { await waBroadcast({ action: 'stop', id: run.id }) } catch (e: any) { setError(e?.message || 'Could not stop it') }
  }

  const openPast = async (id: string) => {
    if (openId === id) { setOpenId(''); return }
    setOpenId(id); setOutcomes([])
    try { const r = await waBroadcast({ action: 'detail', id }); setOutcomes(r.people || []) }
    catch (e: any) { setError(e?.message || 'Could not load the details') }
  }

  const resultLine = (c: Counts) => (
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
      <span style={pill('#E6F4EA', '#17603A')}>{c.sent} sent</span>
      <span style={pill('#E3F0FB', '#12507E')}>{c.delivered} delivered</span>
      <span style={pill('#E3F0FB', '#12507E')}>{c.read} read</span>
      <span style={pill('#FFF4D6', '#7A5200')}>{c.skipped} skipped</span>
      <span style={pill('#FCE4E4', '#8F1D1D')}>{c.failed + c.bounced} failed</span>
      {c.queued > 0 && <span style={pill('var(--surface2)', 'var(--text2)')}>{c.queued} waiting</span>}
    </div>
  )

  return (
    <div style={{ padding: '20px 24px', maxWidth: 1180, margin: '0 auto', boxSizing: 'border-box' }}>
      <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: 1.2, textTransform: 'uppercase', color: 'var(--accent)', marginBottom: 4 }}>MALKIA WELLNESS</div>
      <h1 style={{ fontSize: 22, fontWeight: 800, color: 'var(--text)', margin: 0, display: 'flex', alignItems: 'center', gap: 9 }}><Icon name="send" size={20} />Broadcast</h1>
      <div style={{ ...muted, marginTop: 4, maxWidth: 780 }}>Send one message Meta has approved to many customers at once. Marketing messages reach only people who have agreed to receive them.</div>

      <div style={{ display: 'flex', gap: 8, margin: '16px 0' }}>
        <button onClick={() => setTab('new')} style={tab === 'new' ? primary : btn}><Icon name="plus" size={14} />New broadcast</button>
        <button onClick={() => setTab('history')} style={tab === 'history' ? primary : btn}><Icon name="history" size={14} />History</button>
      </div>

      {error && <div style={{ ...card, borderColor: '#E8A0A0', background: '#FCEDED', color: '#8F1D1D', fontSize: 13 }}>{error}</div>}
      {notice && <div style={{ ...card, borderColor: '#A6D8B8', background: '#EAF7EF', color: '#17603A', fontSize: 13 }}>{notice}</div>}

      {tab === 'new' && loading && <div style={{ ...card, ...muted }}>Loading approved templates...</div>}
      {tab === 'new' && !loading && !canSend && <div style={{ ...card, ...muted }}>Only an administrator can send a broadcast. You can open History to see past ones.</div>}

      {tab === 'new' && !loading && canSend && run && (
        <div style={card}>
          <div style={h2}>{run.done ? 'Finished' : run.stopping ? 'Stopping...' : 'Sending...'}: {run.title}</div>
          <div style={{ height: 10, borderRadius: 999, background: 'var(--surface2)', overflow: 'hidden', marginTop: 10 }}>
            <div style={{ height: '100%', width: `${run.counts.total ? Math.round((run.counts.total - run.counts.queued) / run.counts.total * 100) : 0}%`, background: 'var(--accent)', transition: 'width .3s' }} />
          </div>
          <div style={{ ...muted, marginTop: 6 }}>{run.counts.total - run.counts.queued} of {run.counts.total} done. {run.done ? 'Delivered and read counts keep updating in History as phones receive the message.' : 'Keep this page open until it finishes.'}</div>
          {resultLine(run.counts)}
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            {!run.done && <button onClick={stop} disabled={run.stopping} style={btn}><Icon name="xcircle" size={14} />Stop sending</button>}
            {run.done && <button onClick={() => { setRun(null); setPicked(new Set()) }} style={primary}><Icon name="plus" size={14} />New broadcast</button>}
            {run.done && <button onClick={() => { setRun(null); setTab('history') }} style={btn}><Icon name="history" size={14} />See who got it</button>}
          </div>
        </div>
      )}

      {tab === 'new' && !loading && canSend && !run && <>
        <div style={card}>
          {step(1, 'Choose the message')}
          {templates.length === 0 && <div style={muted}>No approved template can be broadcast yet. Create one under WA Templates and wait for Meta to approve it.</div>}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: 10, marginTop: 8 }}>
            {templates.map(t => (
              <button key={t.id} onClick={() => chooseTemplate(t)} style={{ textAlign: 'left', padding: 12, borderRadius: 10, cursor: 'pointer', background: tplId === t.id ? 'var(--surface2)' : 'var(--surface)', border: `2px solid ${tplId === t.id ? 'var(--accent)' : 'var(--border)'}`, color: 'var(--text)' }}>
                <div style={{ fontSize: 13, fontWeight: 800, wordBreak: 'break-word' }}>{t.name}</div>
                <div style={{ display: 'flex', gap: 6, margin: '6px 0' }}>
                  <span style={pill(t.category === 'MARKETING' ? '#FFF4D6' : '#E3F0FB', t.category === 'MARKETING' ? '#7A5200' : '#12507E')}>{t.category === 'MARKETING' ? 'Marketing' : 'Service'}</span>
                  {t.has_media && <span style={pill('var(--surface2)', 'var(--text2)')}>{t.media_kind === 'image' ? 'Image' : 'PDF'}</span>}
                </div>
                <div style={{ ...muted, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{t.body}</div>
              </button>
            ))}
          </div>

          {tpl && (
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.2fr) minmax(0, 1fr)', gap: 22, marginTop: 14 }}>
              <div>
                {blanks.includes(1) && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, marginTop: 12, cursor: 'pointer' }}>
                    <input type="checkbox" checked={nameIsBlank1} onChange={e => setNameIsBlank1(e.target.checked)} />
                    Blank {'{{1}}'} is each person's own name (filled in for you)
                  </label>
                )}
                {blanks.filter(n => String(n) !== nameBlank).map(n => (
                  <div key={n}>
                    <label style={lbl}>Blank {`{{${n}}}`} <span style={{ fontWeight: 400, color: 'var(--text3)' }}>for example: {tpl.samples?.[String(n)] || 'your wording'}</span></label>
                    <textarea rows={n === 2 ? 1 : 2} value={vars[String(n)] || ''} onChange={e => setVars({ ...vars, [String(n)]: e.target.value })} style={{ ...inp, resize: 'vertical' }} />
                  </div>
                ))}
                {tpl.has_media && (
                  <div>
                    <label style={lbl}>{tpl.media_kind === 'image' ? 'Image (JPG or PNG, up to 5 MB)' : 'PDF (up to 10 MB)'}</label>
                    <input type="file" accept={tpl.media_kind === 'image' ? 'image/jpeg,image/png' : 'application/pdf'} disabled={uploading} onChange={e => attach(e.target.files?.[0])} style={{ fontSize: 13 }} />
                    <div style={{ ...muted, marginTop: 4 }}>{uploading ? 'Uploading...' : media ? `Attached: ${media.label}` : 'Nothing attached yet.'}</div>
                  </div>
                )}
              </div>
              <div>
                <label style={lbl}>How a customer will see it</label>
                <div style={{ background: '#E5DDD5', borderRadius: 12, padding: 14 }}>
                  {tpl.has_media && <div style={{ background: '#D9E7E5', color: '#3B5754', borderRadius: 10, marginBottom: 5, padding: tpl.media_kind === 'image' ? '38px 12px' : '10px 12px', textAlign: 'center', fontSize: 13, fontWeight: 600 }}>{media ? media.label : tpl.media_kind === 'image' ? 'The image' : 'The PDF'}</div>}
                  <div style={{ background: '#fff', color: '#111B21', borderRadius: 10, padding: '9px 11px', fontSize: 14, lineHeight: 1.45, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{fill(tpl.body, { ...vars, ...(nameBlank ? { '1': kind === 'wholesale' ? 'Asha Pharmacy' : 'Neema' } : {}) })}</div>
                </div>
              </div>
            </div>
          )}
        </div>

        {tpl && (
          <div style={card}>
            {step(2, 'Choose who receives it')}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 10, marginTop: 8 }}>
              {KINDS.map(k => (
                <button key={k.id} onClick={() => loadPeople(k.id)} disabled={loadingPeople} style={{ textAlign: 'left', padding: 12, borderRadius: 10, cursor: 'pointer', background: kind === k.id ? 'var(--surface2)' : 'var(--surface)', border: `2px solid ${kind === k.id ? 'var(--accent)' : 'var(--border)'}`, color: 'var(--text)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, fontWeight: 800 }}><Icon name={k.icon} size={16} />{k.label}</div>
                  <div style={{ ...muted, marginTop: 3 }}>{k.note}</div>
                </button>
              ))}
            </div>
            {loadingPeople && <div style={{ ...muted, marginTop: 12 }}>Loading the list...</div>}

            {kind && !loadingPeople && (
              <>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 14 }}>
                  <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search by name or number" style={{ ...inp, maxWidth: 280 }} />
                  <button onClick={() => pickShown(true)} style={btn}><Icon name="check" size={14} />Tick all {shown.length} shown</button>
                  <button onClick={() => pickShown(false)} style={btn}>Untick shown</button>
                  <span style={muted}>{people.length} with a WhatsApp number{noNumber ? `, ${noNumber} left out for having none` : ''}.</span>
                </div>
                <div style={{ maxHeight: 340, overflow: 'auto', border: '1px solid var(--border)', borderRadius: 10, marginTop: 10 }}>
                  {shown.map(p => {
                    const why = blocked(p)
                    return (
                      <label key={p.phone} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '7px 11px', borderBottom: '1px solid var(--border)', fontSize: 13, cursor: 'pointer' }}>
                        <input type="checkbox" checked={picked.has(p.phone)} onChange={() => toggle(p.phone)} />
                        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>{p.name || '(no name)'}</span>
                        <span style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--text3)' }}>{p.phone}</span>
                        {p.no_contact ? <span style={pill('#FCE4E4', '#8F1D1D')}>No contact</span>
                          : p.consent ? <span style={pill('#E6F4EA', '#17603A')}>Agreed</span>
                          : <span style={pill(why ? '#FFF4D6' : 'var(--surface2)', why ? '#7A5200' : 'var(--text3)')}>No consent</span>}
                      </label>
                    )
                  })}
                  {shown.length === 0 && <div style={{ ...muted, padding: 14 }}>Nobody matches.</div>}
                </div>

                <div style={{ marginTop: 12, fontSize: 13.5, color: 'var(--text)' }}>
                  <b>{chosen.length}</b> ticked. <b>{willReceive.length}</b> will receive it{chosen.length - willReceive.length > 0 ? <>, <b>{chosen.length - willReceive.length}</b> will be skipped</> : ''}.
                </div>
                {marketing && needConsent.length > 0 && (
                  <div style={{ marginTop: 10, padding: 12, borderRadius: 10, border: '1px solid #E8C97A', background: '#FFF8E6', color: '#5F4100', fontSize: 13, lineHeight: 1.5 }}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start' }}>
                      <Icon name="alert" size={17} style={{ flexShrink: 0, marginTop: 1 }} />
                      <div>
                        <b>{needConsent.length} of the people you ticked have not agreed to marketing messages,</b> so this message will skip them. If they have agreed (for example by phone, or as account holders who asked for product news), you can record that here. Messaging people who did not agree gets the business number reported and restricted by Meta, which would also stop receipts and invoices.
                        {!askConsent && <div style={{ marginTop: 8 }}><button onClick={() => setAskConsent(true)} style={btn}><Icon name="check" size={14} />Record consent for these {needConsent.length}</button></div>}
                        {askConsent && (
                          <div style={{ marginTop: 8 }}>
                            <label style={{ ...lbl, marginTop: 0, color: '#5F4100' }}>How did they agree? This is saved with your name and today's date.</label>
                            <input value={consentNote} onChange={e => setConsentNote(e.target.value)} placeholder="wholesale account holders, agreed to product news by phone" style={inp} />
                            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                              <button onClick={recordConsent} disabled={busy === 'consent' || consentNote.trim().length < 5} style={primary}>{busy === 'consent' ? 'Recording...' : `Record consent for ${needConsent.length}`}</button>
                              <button onClick={() => setAskConsent(false)} style={btn}>Cancel</button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {tpl && kind && (
          <div style={card}>
            {step(3, 'Test it, then send')}
            {problems.length > 0 && (
              <div style={{ margin: '8px 0', padding: 12, borderRadius: 10, border: '1px solid #E8A0A0', background: '#FCEDED', color: '#8F1D1D', fontSize: 13 }}>
                <b>Fix before sending</b>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18, lineHeight: 1.5 }}>{problems.map((p, i) => <li key={i}>{p}</li>)}</ul>
              </div>
            )}
            <label style={lbl}>Send one copy to your own number first</label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input value={testPhone} onChange={e => setTestPhone(e.target.value)} placeholder="0714 000 000" style={{ ...inp, maxWidth: 220 }} />
              <button onClick={sendTest} disabled={!!busy || !testPhone.trim()} style={btn}><Icon name="eye" size={14} />{busy === 'test' ? 'Sending test...' : 'Send test'}</button>
            </div>
            {willReceive.length > 250 && <div style={{ ...muted, marginTop: 10 }}>Meta limits how many new conversations a business number may start in a day, and the limit is low until the business is verified. If it is reached, the rest will show as failed.</div>}
            <div style={{ marginTop: 14 }}>
              <button onClick={send} disabled={!!busy || willReceive.length === 0} style={{ ...primary, padding: '10px 16px', fontSize: 14, opacity: willReceive.length === 0 ? .5 : 1 }}>
                <Icon name="send" size={16} />{busy === 'send' ? 'Starting...' : `Send to ${willReceive.length} ${willReceive.length === 1 ? 'person' : 'people'}`}
              </button>
              {willReceive.length === 0 && <span style={{ ...muted, marginLeft: 10 }}>Tick at least one person who can receive it.</span>}
            </div>
          </div>
        )}
      </>}

      {tab === 'history' && (
        <div>
          {past.length === 0 && <div style={{ ...card, ...muted }}>No broadcast has been sent yet.</div>}
          {past.map(b => (
            <div key={b.id} style={card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', alignItems: 'flex-start' }}>
                <div style={{ minWidth: 0 }}>
                  <div style={h2}>{b.title}</div>
                  <div style={{ ...muted, marginTop: 2 }}>{b.template_name} to {b.total} {b.audience} · {when(b.created_at)}{b.created_by_name ? ` · ${b.created_by_name}` : ''}</div>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span style={pill(b.status === 'done' ? '#E6F4EA' : b.status === 'stopped' ? '#FCE4E4' : '#FFF4D6', b.status === 'done' ? '#17603A' : b.status === 'stopped' ? '#8F1D1D' : '#7A5200')}>{b.status === 'done' ? 'Finished' : b.status === 'stopped' ? 'Stopped' : 'Sending'}</span>
                  <button onClick={() => openPast(b.id)} style={btn}><Icon name="users" size={14} />{openId === b.id ? 'Hide people' : 'See people'}</button>
                </div>
              </div>
              {resultLine(b.counts)}
              {b.status === 'sending' && b.counts.queued > 0 && canSend && (
                <div style={{ marginTop: 10 }}>
                  <span style={muted}>This one did not finish (the page was closed while sending). </span>
                  <button onClick={async () => { setTab('new'); setRun({ id: b.id, title: b.title, counts: b.counts, done: false, stopping: false }); await drive(b.id, b.title) }} style={btn}><Icon name="play" size={14} />Continue sending</button>
                </div>
              )}
              {openId === b.id && (
                <div style={{ maxHeight: 320, overflow: 'auto', border: '1px solid var(--border)', borderRadius: 10, marginTop: 10 }}>
                  {outcomes.length === 0 && <div style={{ ...muted, padding: 12 }}>Loading...</div>}
                  {outcomes.map(o => (
                    <div key={o.phone} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '7px 11px', borderBottom: '1px solid var(--border)', fontSize: 13 }}>
                      <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>{o.name || '(no name)'}</span>
                      <span style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--text3)' }}>{o.phone}</span>
                      {o.reason && <span style={{ ...muted, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={o.reason}>{o.reason}</span>}
                      <span style={
                        o.status === 'sent' && (o.delivery === 'failed' || o.delivery === 'undelivered') ? pill('#FCE4E4', '#8F1D1D')
                          : o.status === 'sent' ? pill('#E6F4EA', '#17603A')
                          : o.status === 'skipped' ? pill('#FFF4D6', '#7A5200')
                          : o.status === 'failed' ? pill('#FCE4E4', '#8F1D1D') : pill('var(--surface2)', 'var(--text2)')}>
                        {o.status === 'sent' ? (o.delivery === 'read' ? 'Read' : o.delivery === 'delivered' ? 'Delivered' : o.delivery === 'failed' || o.delivery === 'undelivered' ? 'Not delivered' : 'Sent') : o.status === 'skipped' ? 'Skipped' : o.status === 'failed' ? 'Failed' : 'Waiting'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
