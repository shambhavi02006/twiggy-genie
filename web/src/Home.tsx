import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { api, streamChat, type Cart, type Meta, type Msg, type Order, type User } from './api.ts'
import { Logo } from './Auth.tsx'
import { CartPanel, STATUS_TEXT } from './CartPanel.tsx'
import { ConnectDialog, ProfileDialog } from './Profile.tsx'
import { PreviewCard, Trace } from './Trace.tsx'
import { canListen, speak, useListening } from './voice.ts'

/** Just bold and line breaks: enough for chat, with nothing that could inject markup. */
function Rich({ text }: { text: string }) {
  return <p>{text.trim().split(/(\*\*[^*]+\*\*)/).map((s, i) => (s.startsWith('**') && s.endsWith('**') ? <b key={i}>{s.slice(2, -2)}</b> : s))}</p>
}

export function Home({ user, meta, onUser }: { user: User; meta: Meta; onUser: (u: User | null) => void }) {
  const [messages, setMessages] = useState<Msg[]>([])
  const [cart, setCart] = useState<Cart>()
  const [orders, setOrders] = useState<Order[]>([])
  const [ideas, setIdeas] = useState<{ heading: string; prompts: string[] }>()
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [dialog, setDialog] = useState<'profile' | 'connect'>()
  const [voiceOut, setVoiceOut] = useState(false)
  const end = useRef<HTMLDivElement>(null)

  const refresh = useCallback(() => {
    api('GET', '/cart').then(setCart, () => {})
    api('GET', '/orders').then((r) => setOrders(r.orders), () => {})
  }, [])
  const note = useCallback((role: 'status' | 'error', text: string) => setMessages((m) => [...m, { role, text, tools: [] }]), [])

  useEffect(() => {
    api('GET', '/chat').then((r) => setMessages(r.messages), () => {})
    const events = new EventSource('/api/events')
    events.onopen = refresh // also after a reconnect, when events may have been missed
    events.onmessage = (e) => {
      const ev = JSON.parse(e.data)
      refresh()
      if (ev.type === 'order' && ev.status !== 'PLACED') note('status', `${STATUS_TEXT[ev.status]} · ${ev.restaurant_name}`)
    }
    return () => events.close()
  }, [refresh, note])
  useEffect(() => { api('GET', '/suggestions').then(setIdeas, () => {}); refresh() }, [user, refresh])
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }) }, [messages])

  const send = async (text: string, aloud = voiceOut) => {
    text = text.trim()
    if (!text || busy) return
    setInput('')
    setBusy(true)
    setMessages((m) => [...m, { role: 'user', text, tools: [] }, { role: 'assistant', text: '', tools: [] }])
    // Status lines can arrive mid-answer, so update Genie's latest message, not the last one.
    const patch = (fn: (m: Msg) => Msg) => setMessages((all) => {
      const i = all.findLastIndex((m) => m.role === 'assistant')
      return all.map((m, n) => (n === i ? fn(m) : m))
    })
    let spoken = ''
    try {
      await streamChat(text, (e) => {
        if (e.type === 'text') { spoken += e.delta; patch((m) => ({ ...m, text: m.text + e.delta })) }
        if (e.type === 'tool_start') patch((m) => ({ ...m, tools: [...m.tools, { id: e.id, name: e.name, args: e.args }] }))
        if (e.type === 'tool_end') patch((m) => ({ ...m, tools: m.tools.map((t) => (t.id === e.id ? { ...t, ok: e.ok, ms: e.ms, result: e.result } : t)) }))
        if (e.type === 'error') note('error', e.message)
      })
      if (aloud && spoken) speak(spoken)
    } catch (e: any) { note('error', e.message) }
    setBusy(false)
    refresh()
  }
  const mic = useListening((t, final) => { setInput(t); if (final) { setVoiceOut(true); void send(t, true) } }, (m) => note('error', m))

  const lastTalk = messages.findLastIndex((m) => m.role === 'assistant')
  return (
    <div className="home">
      <header className="top">
        <Logo />
        <span className="grow" />
        <button className="secondary" onClick={() => setDialog('connect')}>Connect an assistant</button>
        <button className="secondary" onClick={() => setDialog('profile')}>{user.name.split(' ')[0]}’s profile</button>
        <button className="link" onClick={() => api('POST', '/logout').finally(() => onUser(null))}>Log out</button>
      </header>
      <main className="chat">
        <div className="log" role="log" aria-live="polite" aria-busy={busy}>
          {!messages.length && (
            <div className="welcome">
              <h1>{ideas?.heading ?? 'What are you in the mood for?'}</h1>
              <div className="ideas">{ideas?.prompts.map((p) => <button key={p} disabled={!meta.agent} onClick={() => send(p)}>{p}</button>)}</div>
            </div>
          )}
          {!meta.agent && <p className="msg error">Genie has no language model configured. Set an API key on the server to chat. The MCP server works without one.</p>}
          {messages.map((m, i) => {
            const preview = m.tools.findLast((t) => t.name === 'preview_order' && t.ok)?.result
            const thinking = busy && i === lastTalk && !m.text && m.tools.every((t) => t.ok !== undefined)
            return (
              <article key={i} className={`msg ${m.role}`}>
                <Trace tools={m.tools} />
                {preview && <PreviewCard p={preview} live={i === lastTalk && !busy && !!cart?.items.length} onYes={() => send('Yes, place this order')} />}
                {thinking && <p className="thinking">Genie is thinking…</p>}
                {m.text && <Rich text={m.text} />}
              </article>
            )
          })}
          <div ref={end} />
        </div>
        <form className="composer" onSubmit={(e: FormEvent) => { e.preventDefault(); void send(input) }}>
          <input value={input} onChange={(e) => setInput(e.target.value)} maxLength={2000} aria-label="Message Genie" placeholder={mic.listening ? 'Listening…' : 'Something spicy under ₹300, in 30 minutes'} disabled={!meta.agent} autoFocus />
          {canListen && <button type="button" className={`icon mic ${mic.listening ? 'on' : ''}`} aria-pressed={mic.listening} aria-label={mic.listening ? 'Stop listening' : 'Speak'} onClick={mic.toggle} disabled={busy || !meta.agent}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>
          </button>}
          <button className="primary" disabled={busy || !input.trim()}>Send</button>
        </form>
        <p className="under">
          <label><input type="checkbox" checked={voiceOut} onChange={(e) => { setVoiceOut(e.target.checked); if (!e.target.checked) speechSynthesis.cancel() }} /> Read replies aloud</label>
          {messages.length > 0 && <button className="link" disabled={busy} onClick={() => api('DELETE', '/chat').then(() => setMessages([]), (e) => note('error', e.message))}>Clear chat</button>}
        </p>
      </main>
      <CartPanel cart={cart} orders={orders} busy={busy || !meta.agent} onCheckout={() => send('Show me the preview of my cart')} onError={(m) => note('error', m)} />
      {dialog === 'profile' && <ProfileDialog meta={meta} user={user} onUser={onUser} onClose={() => setDialog(undefined)} />}
      {dialog === 'connect' && <ConnectDialog onClose={() => setDialog(undefined)} />}
    </div>
  )
}
