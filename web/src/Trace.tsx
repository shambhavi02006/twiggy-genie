import type { ToolRun } from './api.ts'
import { VegMark } from './CartPanel.tsx'

/** One readable line per tool call; the raw input and output are a click away. */
function describe(t: ToolRun): string {
  const a = t.args
  const r = t.result
  if (r?.error) return r.error.message
  switch (t.name) {
    case 'search_restaurants': {
      const what = [a.query, a.cuisine, a.min_spice >= 3 && 'spicy', a.max_price && `under ₹${a.max_price}`, a.max_eta_minutes && `within ${a.max_eta_minutes} min`].filter(Boolean).join(', ') || 'nearby food'
      return r ? `Searched for ${what}: ${r.total_matching_dishes} safe ${r.total_matching_dishes === 1 ? 'dish' : 'dishes'}` : `Searching for ${what}`
    }
    case 'get_menu': return r ? `Read the menu of ${r.restaurant.name}` : 'Reading the menu'
    case 'add_to_cart': return r ? `Added ${r.items.find((i: any) => i.dish_id === a.dish_id)?.name ?? 'a dish'} to the cart` : 'Adding to the cart'
    case 'update_cart_item': return a.quantity === 0 ? 'Removed a dish' : `Changed the quantity to ${a.quantity}`
    case 'view_cart': return 'Checked the cart'
    case 'preview_order': return r ? `Prepared a preview, ₹${r.total}` : 'Preparing a preview'
    case 'place_order': return !r ? 'Placing the order' : r.status === 'placed' ? `Placed order ${r.order.order_id}` : 'High-value order: needs one more yes'
    case 'track_order': return 'Checked the order status'
    case 'cancel_order': return r ? 'Cancelled the order' : 'Cancelling the order'
    case 'get_usual': return 'Looked up your past orders'
    default: return t.name
  }
}

export function Trace({ tools }: { tools: ToolRun[] }) {
  if (!tools.length) return null
  return (
    <ul className="trace">
      {tools.map((t) => (
        <li key={t.id} className={t.ok === undefined ? 'running' : t.ok ? 'ok' : 'refused'}>
          <details>
            <summary><span>{describe(t)}</span>{t.ms !== undefined && <small>{t.ms} ms</small>}</summary>
            <pre>{t.name} {JSON.stringify(t.args, null, 2)}{t.result && '\n\n' + JSON.stringify(t.result, null, 2)}</pre>
          </details>
        </li>
      ))}
    </ul>
  )
}

/** Drawn from the tool result, so what the user approves never depends on the model's wording. */
export function PreviewCard({ p, live, onYes }: { p: any; live: boolean; onYes: () => void }) {
  return (
    <section className="preview" aria-label="Order preview">
      <h3>{p.restaurant.name}</h3>
      <ul>{p.items.map((i: any) => <li key={i.dish_id + (i.added_by ?? '')}><VegMark type={i.veg_type} /><span className="grow">{i.quantity} × {i.name}</span><span className="money">₹{i.line_total}</span></li>)}</ul>
      <p className="total"><span>Total</span><b>₹{p.total}</b></p>
      <p className="hint">Arrives in about {p.eta_minutes} min at {p.delivery_address}</p>
      {p.warnings.map((w: string) => <p className="warn" key={w}>{w}</p>)}
      {live && <button className="primary" onClick={onYes}>Yes, place this order</button>}
    </section>
  )
}
