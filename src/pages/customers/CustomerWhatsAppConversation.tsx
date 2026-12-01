import { useEffect, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { waShopReference } from '../../lib/waShopReference'

interface ContactChoice {
  phone: string
  match_kind: 'linked' | 'suggested'
}

interface Message {
  id: string
  direction: 'in' | 'out'
  body: string | null
  status: string | null
  created_at: string
  media_type: string | null
}

const messageDate = new Intl.DateTimeFormat('en-TZ', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Dar_es_Salaam',
})

export default function CustomerWhatsAppConversation({ customerId, onOpenInbox }: {
  customerId: string
  onOpenInbox?: (phone: string) => void
}) {
  const [contacts, setContacts] = useState<ContactChoice[] | null>(null)
  const [activePhone, setActivePhone] = useState('')
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    let cancelled = false
    supabase.rpc('wa_customer_contact_choices', { p_customer_id: customerId }).then(({ data, error }) => {
      if (cancelled) return
      if (error) {
        setError(error.code === '42501' ? 'WhatsApp Inbox access is required to view conversations.' : 'Could not load the WhatsApp conversation.')
        return
      }
      const choices = (data ?? []) as ContactChoice[]
      setContacts(choices)
      setActivePhone(choices[0]?.phone ?? '')
    })
    return () => { cancelled = true }
  }, [customerId, refresh])

  const contact = contacts?.find(choice => choice.phone === activePhone)
  const reload = () => {
    setContacts(null)
    setError('')
    setRefresh(value => value + 1)
  }

  return (
    <section aria-label="WhatsApp conversation" style={{ background: 'var(--surface)', border: '1px solid var(--border)', borderRadius: 12, padding: 16 }}>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0, fontSize: 15 }}>WhatsApp conversation</h3>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {contacts && contacts.length > 1 && (
            <select aria-label="WhatsApp conversation number" className="form-control" value={activePhone} onChange={event => setActivePhone(event.target.value)}>
              {contacts.map(choice => <option key={choice.phone} value={choice.phone}>{choice.phone}</option>)}
            </select>
          )}
          {contact && onOpenInbox && (
            <button type="button" className="btn btn-secondary" onClick={() => onOpenInbox(contact.phone)}>Open in WhatsApp Inbox</button>
          )}
        </div>
      </div>
      {error ? (
        <p role="status" style={{ color: 'var(--text3)' }}>{error} <button type="button" className="btn btn-secondary" onClick={reload}>Retry</button></p>
      ) : !contacts ? (
        <p role="status" style={{ color: 'var(--text3)' }}>Loading conversation…</p>
      ) : contact?.match_kind === 'linked' ? (
        <ConversationMessages key={contact.phone} phone={contact.phone} />
      ) : contact?.match_kind === 'suggested' ? (
        <p style={{ color: 'var(--text3)' }}>One Inbox conversation matches the saved number. Open it to verify the match.</p>
      ) : (
        <p style={{ color: 'var(--text3)' }}>No WhatsApp Inbox conversation is linked to this customer.</p>
      )}
    </section>
  )
}

function ConversationMessages({ phone }: { phone: string }) {
  const [messages, setMessages] = useState<Message[] | null>(null)
  const [error, setError] = useState(false)
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    let cancelled = false
    supabase.rpc('wa_messages_list', { p_phone: phone, p_limit: 100 }).then(({ data, error }) => {
      if (cancelled) return
      if (error) setError(true)
      else setMessages((data ?? []) as Message[])
    })
    return () => { cancelled = true }
  }, [phone, refresh])

  return <>
    <p style={{ color: 'var(--text3)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, margin: '8px 0' }}>
      <span role="status">{error ? 'Could not load messages.' : !messages ? 'Loading messages…' : !messages.length ? 'No messages yet.' : messages.length === 100 ? 'Most recent 100 messages' : `${messages.length} message${messages.length === 1 ? '' : 's'}`}</span>
      <button type="button" className="btn btn-secondary" onClick={() => {
        setMessages(null)
        setError(false)
        setRefresh(value => value + 1)
      }}>Refresh</button>
    </p>
    {messages && messages.length > 0 && <ul style={{ padding: 0, margin: 0, listStyle: 'none' }}>
      {messages.map(message => {
        const incoming = message.direction === 'in'
        const reference = incoming ? waShopReference(message.body) : undefined
        const body = message.body?.startsWith('[tpl] ') ? message.body.slice(6) : message.body
        return (
          <li key={message.id} style={{ padding: '12px 0', borderTop: '1px solid var(--border)' }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 12, color: 'var(--text3)' }}>
              <strong>{incoming ? 'Received' : 'Outgoing'}</strong>
              <time dateTime={message.created_at}>{messageDate.format(new Date(message.created_at))}</time>
              {!incoming && message.status && <span style={{ textTransform: 'capitalize' }}>{message.status.replace(/_/g, ' ')}</span>}
              {reference && <strong>Shop inquiry · {reference}</strong>}
            </div>
            {body && <div style={{ marginTop: 4, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{body}</div>}
            {message.media_type && <div style={{ marginTop: 4, color: 'var(--text3)' }}>Attachment available in WhatsApp Inbox</div>}
          </li>
        )
      })}
    </ul>}
  </>
}
