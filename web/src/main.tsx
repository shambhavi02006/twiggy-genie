import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { api, type Meta, type User } from './api.ts'
import { Auth } from './Auth.tsx'
import { Group } from './Group.tsx'
import { Home } from './Home.tsx'
import './styles.css'

function App() {
  const [user, setUser] = useState<User | null>()
  const [meta, setMeta] = useState<Meta>()
  const [failed, setFailed] = useState('')
  useEffect(() => {
    api<Meta>('GET', '/meta').then(setMeta, (e) => setFailed(e.message))
    api('GET', '/me').then((r) => setUser(r.user), () => setUser(null))
  }, [])
  if (failed) return <p className="splash">{failed}</p>
  if (!meta || user === undefined) return <p className="splash">Loading Twiggy…</p>
  return user ? <Home user={user} meta={meta} onUser={setUser} /> : <Auth meta={meta} onUser={setUser} />
}

const group = location.pathname.match(/^\/g\/([\w-]+)$/)?.[1]
createRoot(document.getElementById('root')!).render(group ? <Group code={group} /> : <App />)
