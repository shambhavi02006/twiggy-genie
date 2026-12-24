import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { api, type Meta, type User } from './api.ts'

const DIETS = [['veg', 'Vegetarian'], ['eggetarian', 'Eggetarian'], ['jain', 'Jain'], ['nonveg', 'Non-vegetarian']]
export const readProfile = (f: FormData) => ({
  diet: f.get('diet'), allergens: [...f.getAll('allergens'), ...String(f.get('other') ?? '').split(',')].map((s) => String(s).trim()).filter(Boolean),
  city: f.get('city'), area: f.get('area'), address: f.get('address'), budget: Number(f.get('budget')) || null,
})

export function ProfileFields({ meta, user }: { meta: Meta; user?: User }) {
  const [city, setCity] = useState(user?.city ?? Object.keys(meta.cities)[0])
  const parts = user?.address.split(', ') ?? []
  const area = parts.at(-2)
  return (
    <>
      <fieldset>
        <legend>Diet</legend>
        <div className="chips">
          {DIETS.map(([v, l]) => <label key={v} className="chip"><input type="radio" name="diet" value={v} required defaultChecked={(user?.diet ?? 'veg') === v} />{l}</label>)}
        </div>
      </fieldset>
      <fieldset>
        <legend>Allergies</legend>
        <div className="chips">
          {meta.allergens.map((a) => <label key={a} className="chip"><input type="checkbox" name="allergens" value={a} defaultChecked={user?.allergens.includes(a)} />{a.replace('_', ' ')}</label>)}
        </div>
        <input name="other" aria-label="Other allergies, separated by commas" placeholder="Others, such as fish or mustard" defaultValue={user?.allergens.filter((a) => !meta.allergens.includes(a)).map((a) => a.replace(/_/g, ' ')).join(', ')} />
      </fieldset>
      <div className="row">
        <label>City<select name="city" value={city} onChange={(e) => setCity(e.target.value)}>{Object.keys(meta.cities).map((c) => <option key={c}>{c}</option>)}</select></label>
        <label>Area<select name="area" key={city} defaultValue={area}>{meta.cities[city].map((a) => <option key={a}>{a}</option>)}</select></label>
      </div>
      <div className="row">
        <label>Flat, street<input name="address" maxLength={200} defaultValue={parts.slice(0, -2).join(', ')} autoComplete="street-address" /></label>
        <label>Usual budget (₹)<input name="budget" type="number" min={1} max={100000} defaultValue={user?.budget ?? 500} /></label>
      </div>
    </>
  )
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current?.showModal() }, [])
  return (
    <dialog ref={ref} onClose={onClose} onClick={(e) => { if (e.target === ref.current) ref.current?.close() }}>
      <div className="dialog-body">
        <header><h2>{title}</h2><button className="icon" aria-label="Close" onClick={() => ref.current?.close()}>✕</button></header>
        {children}
      </div>
    </dialog>
  )
}

export function ProfileDialog({ meta, user, onUser, onClose }: { meta: Meta; user: User; onUser: (u: User) => void; onClose: () => void }) {
  const [error, setError] = useState('')
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    try {
      onUser((await api('PUT', '/me', readProfile(new FormData(e.currentTarget)))).user)
      onClose()
    } catch (err: any) { setError(err.message) }
  }
  return (
    <Dialog title="Your profile" onClose={onClose}>
      <form onSubmit={save}>
        <ProfileFields meta={meta} user={user} />
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary">Save profile</button>
      </form>
    </Dialog>
  )
}

export function ConnectDialog({ onClose }: { onClose: () => void }) {
  const [t, setT] = useState<{ token: string; url: string }>()
  const [error, setError] = useState('')
  const cursor = t && JSON.stringify({ mcpServers: { twiggy: { url: t.url, headers: { Authorization: `Bearer ${t.token}` } } } }, null, 2)
  const claude = t && JSON.stringify({ mcpServers: { twiggy: { command: 'npx', args: ['-y', 'mcp-remote', t.url, '--header', 'Authorization:${TWIGGY_AUTH}'], env: { TWIGGY_AUTH: `Bearer ${t.token}` } } } }, null, 2)
  return (
    <Dialog title="Connect an AI assistant" onClose={onClose}>
      <p>Order from Claude, Cursor or any MCP client with your own token. It carries your diet and allergy rules with it.</p>
      {!t ? (
        <>
          <button className="primary" onClick={() => api('POST', '/mcp-token').then(setT, (e) => setError(e.message))}>Create token</button>
          <p className="hint">A new token replaces your previous one.</p>
          {error && <p className="error" role="alert">{error}</p>}
        </>
      ) : (
        <>
          <Snippet label="Server URL" text={t.url} />
          <Snippet label="Token (shown once, valid 90 days)" text={t.token} />
          <Snippet label="Cursor: ~/.cursor/mcp.json" text={cursor!} />
          <Snippet label="Claude Desktop: claude_desktop_config.json" text={claude!} />
        </>
      )}
    </Dialog>
  )
}

function Snippet({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="snippet">
      <div><span>{label}</span><button className="link" onClick={() => navigator.clipboard.writeText(text).then(() => setCopied(true))}>{copied ? 'Copied' : 'Copy'}</button></div>
      <pre>{text}</pre>
    </div>
  )
}
