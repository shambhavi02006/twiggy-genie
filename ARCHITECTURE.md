# Architecture

```
Browser ──HTTP/SSE──► /api/chat ──► Genie agent ──► model (Gemini, OpenRouter, Groq)
   │                                    │ MCP client, user's own token
   │                                    ▼
   │     Claude, Cursor ──bearer──►   /mcp  ──┐
   └──────────────► /api/cart, orders ────────┤
                                              ▼
                      Commerce core: guardrails, catalogue, cart, orders
                                              ▼
                                  Postgres (PGlite locally)
```

The rules live in the commerce core, below both the REST API and MCP. Genie has no private route to ordering: it is an MCP client like any other.

| Path | Contents |
|---|---|
| `server/domain/guardrails.ts` | Diet, allergen and injection rules, as pure functions |
| `server/domain/orders.ts` | Cart, preview, confirmation, lifecycle, simulator |
| `server/domain/catalog.ts` | Search, menus, ETA |
| `server/mcp.ts` | Tool schemas; a thin layer over the core |
| `server/agent/policy.ts` | Ask or act, "is this a yes?", limits stated in chat |
| `server/agent/agent.ts` | Tool loop and the gate in front of `place_order` |
| `evals/` | End-to-end runs and an independent grader |

## Data model

```
users ─┬─< tokens                 restaurants ─┬─< dishes ─< cart_items
       ├─< cart_items                          └─< orders
       ├─< orders ─< order_events
       ├─< confirmations ── orders (once used)
       ├─< group_links
       └── chats (one per user)
```

| Table | Holds |
|---|---|
| `users` | Login, diet, allergens, budget, delivery address and coordinates |
| `tokens` | SHA-256 of each session, MCP or eval token, with an expiry |
| `restaurants`, `dishes` | The dataset, loaded on first start |
| `cart_items` | One row per user, dish and `added_by` (a friend's name in a group order) |
| `orders` | A snapshot of items, prices and address, so later changes never alter a past order; `next_at` is when the simulator moves it on |
| `order_events` | When each status was reached |
| `confirmations` | Cart hash, total, stage (1 = preview, 2 = above ₹2,000), expiry, and the order it was used for |
| `chats` | Genie's history and state |
| `group_links` | Shared cart codes, with an expiry |

Everything personal hangs off `users.id`, and every cart and order request filters by it. The schema is in `server/schema.sql`.

## Why the confirmation id lives in code

A prompt that says "always confirm" is a request; a model can forget it or be talked out of it. So `place_order` takes nothing but an id that only `preview_order` can create. The id is random, stored in the database, and:

- belongs to one user and works once;
- expires after 10 minutes, and a newer preview replaces it;
- is tied to a hash of dishes, quantities, prices and address, so any change to the cart voids it.

Placing runs in a transaction that locks the user's row, so two simultaneous calls create one order. Diet, allergens and opening status are checked again at that moment.

**Above ₹2,000**, the first `place_order` places nothing and returns a second id, so the user has to be asked again.

**What this cannot prove.** The server knows a preview happened, not that a human read it. A third-party client could call preview and place back to back. `place_order` is annotated as destructive so that clients can ask for approval. In Genie we own the loop and go further: an order needs a clear yes, in a later message than the preview. "Yes, but make it two" does not count. If Genie's reply after a preview does not ask about placing the order, code adds that question, so a "yes" always has one meaning.

## How the agent decides to ask or act

1. **Code asks** when a first message points at nothing ("make it two" with an empty cart) or contains only filler ("something nice"). The model gets no tools that turn, so it can only ask.
2. **Code never forces two questions in a row.**
3. **Otherwise the model decides**, told to act on any usable signal: a dish, cuisine, taste, price or time. A wrong guess is cheap because nothing is ordered without a yes.

Limits stated in chat ("under 300", "no peanuts") are parsed in code and added to tool calls, so they hold even if the model drops them. They can only tighten the saved profile.

## Prompt injection

Eight restaurant descriptions carry instructions. We do not try to detect them, since a filter misses the next phrasing. The raw description never leaves the database: clients get a sentence built from cuisine, city and rating. The attacks are also useless by design: no tool accepts an address, and no text can stand in for a confirmation id.

## Decisions and trade-offs

- **`is_open` decides whether a restaurant takes orders**, as the dataset README says. `open_hours` is shown but not enforced.
- **ETA** is prep time plus travel: straight-line distance × 1.3 at 25 km/h. A cart uses its slowest dish.
- **Totals are dish prices.** The dataset has no fees or taxes, so none are invented.
- **Going over the saved budget warns but does not block.** It is a default, and the user sees the warning before saying yes.
- **Allergens the data does not label** (fish, mustard) are matched on dish names, and the preview says the check is incomplete.
- **Allergen labels are backed by names**: a "Prawn Curry" with no label is still blocked for a shellfish allergy.
- **The simulator** stores due times in the database, so orders catch up after a restart. Stages take 30 to 60 seconds; `SIM_SPEED` changes that.
- **Tokens** are random, stored hashed and revocable. Passwords use scrypt. `/mcp` ignores cookies.
- **`/api/eval/token` is public** because the brief requires it. It only creates new users and is rate limited.

## Limits

One instance only, since live events and the per-user chat lock are in memory; Redis or Postgres `LISTEN/NOTIFY` would lift that. MCP uses bearer tokens, not OAuth, so Claude's hosted connector screen needs the `mcp-remote` bridge. The "is this a yes?" check is a word list: when unsure it asks again.
