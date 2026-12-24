import { useEffect, useState } from 'react'
import { api } from './api.ts'
import { Logo } from './Auth.tsx'
import { VegMark } from './CartPanel.tsx'

export function Group({ code }: { code: string }) {
  const [g, setG] = useState<any>()
  const [name, setName] = useState(localStorage.getItem('twiggy_friend') ?? '')
  const [error, setError] = useState('')
  useEffect(() => {
    const load = () => api('GET', `/group/${code}`).then(setG, (e) => setError(e.message))
    void load()
    const t = setInterval(load, 5000)
    return () => clearInterval(t)
  }, [code])
  const add = async (dish_id: string) => {
    setError('')
    if (!name.trim()) return setError('Enter your name first, so the host knows who is eating what.')
    localStorage.setItem('twiggy_friend', name)
    try { setG(await api('POST', `/group/${code}/items`, { name, dish_id, quantity: 1 })) } catch (e: any) { setError(e.message) }
  }
  if (!g) return <p className="splash">{error || 'Opening the group order…'}</p>
  return (
    <main className="group">
      <Logo />
      <h1>{g.host} is ordering{g.restaurant ? ` from ${g.restaurant.name}` : ''}</h1>
      {!g.restaurant ? <p>The cart is empty. The order may already be on its way, so check with {g.host}.</p> : (
        <>
          <p>Add what you want. {g.host} reviews everything and places the order.</p>
          <label className="friend">Your name<input value={name} onChange={(e) => setName(e.target.value)} maxLength={30} /></label>
          {error && <p className="error" role="alert">{error}</p>}
          <div className="group-cols">
            <ul className="menu">
              {g.menu.map((d: any) => (
                <li key={d.dish_id}><VegMark type={d.veg_type} />
                  <span className="grow">{d.name}<small>{['Spice ' + d.spice_level + '/5', d.allergens.length && 'contains ' + d.allergens.join(', ').replace(/_/g, ' ')].filter(Boolean).join(' · ')}</small></span>
                  <span className="money">₹{d.price}</span><button className="secondary" onClick={() => add(d.dish_id)} aria-label={`Add ${d.name}`}>Add</button></li>
              ))}
            </ul>
            <aside><h2>So far</h2>
              <ul>{g.items.map((i: any, n: number) => <li key={n}><span className="grow">{i.quantity} × {i.name}<small>{i.added_by ?? g.host}</small></span><span className="money">₹{i.line_total}</span></li>)}</ul>
              <p className="total"><span>Total</span><b>₹{g.total}</b></p>
            </aside>
          </div>
        </>
      )}
    </main>
  )
}
