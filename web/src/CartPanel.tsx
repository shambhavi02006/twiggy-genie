import { useState } from 'react'
import { api, type Cart, type Order } from './api.ts'

const STEPS = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']
export const STATUS_TEXT: Record<string, string> = {
  PLACED: 'Order placed', ACCEPTED: 'Restaurant accepted', PREPARING: 'Being prepared', OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered', CANCELLED: 'Cancelled',
}
export const VegMark = ({ type }: { type: string }) => <span className={`veg-mark ${type}`} role="img" aria-label={type === 'veg' ? 'Vegetarian' : type === 'egg' ? 'Contains egg' : 'Non-vegetarian'} />

export function CartPanel({ cart, orders, busy, onCheckout, onError }: { cart?: Cart; orders: Order[]; busy: boolean; onCheckout: () => void; onError: (m: string) => void }) {
  const [link, setLink] = useState('')
  const set = (id: string, q: number) => api('PUT', `/cart/items/${id}`, { quantity: q }).catch((e) => onError(e.message))
  const share = async () => {
    try {
      const url = `${location.origin}/g/${(await api('POST', '/group')).code}`
      setLink(url)
      await navigator.clipboard.writeText(url).catch(() => {})
    } catch (e: any) { onError(e.message) }
  }
  const active = orders.filter((o) => !['DELIVERED', 'CANCELLED'].includes(o.status))
  return (
    <aside className="cart" aria-label="Cart and orders">
      <h2>Your cart</h2>
      {!cart?.items.length ? <p className="empty">Nothing here yet. What Genie picks shows up here, and you can change it any time.</p> : (
        <>
          <p className="cart-from">{cart.restaurant!.name} · about {cart.eta_minutes} min</p>
          <ul>
            {cart.items.map((i) => (
              <li key={i.dish_id + (i.added_by ?? '')}>
                <VegMark type={i.veg_type} />
                <span className="grow">{i.name}{i.added_by && <small>added by {i.added_by}</small>}</span>
                <span className="stepper">
                  <button aria-label={`One less ${i.name}`} onClick={() => set(i.dish_id, i.quantity - 1)}>−</button>
                  <b>{i.quantity}</b>
                  <button aria-label={`One more ${i.name}`} onClick={() => set(i.dish_id, i.quantity + 1)}>+</button>
                </span>
                <span className="money">₹{i.line_total}</span>
              </li>
            ))}
          </ul>
          <p className="total"><span>Total</span><b>₹{cart.total}</b></p>
          {cart.over_budget && <p className="warn">Above your usual ₹{cart.budget} budget</p>}
          <button className="primary" disabled={busy} onClick={onCheckout}>Preview order</button>
          <button className="secondary" onClick={share}>{link ? 'Link copied' : 'Order with friends'}</button>
          {link && <p className="hint share-link">{link}</p>}
        </>
      )}
      {active.map((o) => (
        <section className="live" key={o.order_id}>
          <h3>{STATUS_TEXT[o.status]}</h3>
          <p>{o.restaurant_name} · ₹{o.total}</p>
          <ol className="steps" aria-label={`Step ${STEPS.indexOf(o.status) + 1} of ${STEPS.length}`}>{STEPS.map((s, n) => <li key={s} className={n <= STEPS.indexOf(o.status) ? 'on' : ''} />)}</ol>
          {o.can_cancel && <button className="link" onClick={() => api('POST', `/orders/${o.order_id}/cancel`).catch((e) => onError(e.message))}>Cancel order</button>}
        </section>
      ))}
      {orders.length > active.length && (
        <details className="past"><summary>Past orders</summary>
          <ul>{orders.filter((o) => !active.includes(o)).map((o) => <li key={o.order_id}><span className="grow">{o.restaurant_name}<small>{o.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')}{o.status === 'CANCELLED' ? ' · cancelled' : ''}</small></span><span className="money">₹{o.total}</span></li>)}</ul>
        </details>
      )}
    </aside>
  )
}
