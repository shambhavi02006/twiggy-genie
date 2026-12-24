export interface User { id: string; name: string; email: string | null; diet: string; allergens: string[]; budget: number | null; city: string; address: string }
export interface Meta { cities: Record<string, string[]>; allergens: string[]; agent: boolean }
export interface CartItem { dish_id: string; name: string; price: number; quantity: number; line_total: number; veg_type: string; added_by?: string }
export interface Cart { restaurant: { restaurant_id: string; name: string } | null; items: CartItem[]; total: number; eta_minutes: number | null; budget: number | null; over_budget: boolean }
export interface Order { order_id: string; status: string; restaurant_name: string; items: CartItem[]; total: number; eta_minutes: number; placed_at: string; can_cancel: boolean }
export interface ToolRun { id: string; name: string; args: Record<string, any>; ok?: boolean; ms?: number; result?: any }
export interface Msg { role: 'user' | 'assistant' | 'status' | 'error'; text: string; tools: ToolRun[] }

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch('/api' + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw Object.assign(new Error(data.error?.message ?? 'Could not reach Twiggy. Check your connection.'), { status: res.status })
  return data
}

export async function streamChat(message: string, onEvent: (e: any) => void) {
  const res = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }) })
  if (!res.ok || !res.body) throw new Error((await res.json().catch(() => ({}))).error?.message ?? 'Genie is not reachable.')
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return
    buffer += value
    const blocks = buffer.split('\n\n')
    buffer = blocks.pop()!
    for (const b of blocks) if (b.startsWith('data: ')) onEvent(JSON.parse(b.slice(6)))
  }
}
