import { useState, type FormEvent } from 'react'
import { api, type Meta, type User } from './api.ts'
import { ProfileFields, readProfile } from './Profile.tsx'

export function Logo() {
  return (
    <span className="logo">
      <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16 27V13M16 18c-5 0-8-3-8-8 5 0 8 3 8 8Zm0-3c0-6 3-9 8-9 0 6-3 9-8 9Z" /></svg>
      Twiggy
    </span>
  )
}

export function Auth({ meta, onUser }: { meta: Meta; onUser: (u: User) => void }) {
  const [mode, setMode] = useState<'login' | 'signup'>('signup')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    const creds = { email: f.get('email'), password: f.get('password') }
    setBusy(true)
    setError('')
    try {
      const r = await api('POST', '/' + mode, mode === 'login' ? creds : { ...creds, name: f.get('name'), ...readProfile(f) })
      onUser(r.user)
    } catch (err: any) { setError(err.message) }
    setBusy(false)
  }
  return (
    <main className="auth">
      <section className="auth-pitch">
        <Logo />
        <h1>Tell Genie what you feel like eating.</h1>
        <p>It knows your diet, your allergies and your budget, and it never orders until you say yes.</p>
      </section>
      <form onSubmit={submit} className="auth-form">
        <h2>{mode === 'signup' ? 'Create your account' : 'Welcome back'}</h2>
        {mode === 'signup' && <label>Name<input name="name" required maxLength={60} autoComplete="name" /></label>}
        <label>Email<input name="email" type="email" required autoComplete="email" /></label>
        <label>Password<input name="password" type="password" required minLength={mode === 'signup' ? 8 : 1} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} /></label>
        {mode === 'signup' && <ProfileFields meta={meta} />}
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{mode === 'signup' ? 'Create account' : 'Log in'}</button>
        <button type="button" className="link" onClick={() => { setMode(mode === 'signup' ? 'login' : 'signup'); setError('') }}>
          {mode === 'signup' ? 'I already have an account' : 'Create a new account'}
        </button>
      </form>
    </main>
  )
}
