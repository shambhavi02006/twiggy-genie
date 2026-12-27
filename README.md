# Twiggy Genie

**Live:** https://twiggy-genie-dtvo.onrender.com (MCP server at `https://twiggy-genie-dtvo.onrender.com/mcp`). It runs on a free instance that sleeps when idle, so the first request can take about a minute.

Order food from any AI assistant, over MCP. One service contains three pieces:

- **Commerce API**: restaurants, menus, carts, orders and an order simulator, seeded from the Twiggy dataset.
- **MCP server** at `/mcp`: Streamable HTTP, one bearer token per user, typed inputs and outputs.
- **Genie**: a streaming web chat that orders through that same MCP server.

[ARCHITECTURE.md](ARCHITECTURE.md) explains how it works and why.

## Run it

Needs Node 22.18 or newer (CI and Docker use 24).

```sh
npm install
cp .env.example .env    # add one model key: Gemini, OpenRouter or Groq
npm run build           # builds the web app
npm start               # http://localhost:3000
```

Without `DATABASE_URL` it uses embedded Postgres in `.data/`. The MCP server works without a model key; only the chat needs one. If several keys are set, Genie falls back to the next provider when one is rate limited or out of credit.

| Command | What it does |
|---|---|
| `npm test` | Unit, integration and agent tests, with a real MCP client and a scripted model |
| `npm run smoke:mcp -- <url>` | Walks search, cart, preview, place, track and cancel over MCP |
| `npm run eval` | Runs the 40 sample intents against the real model |
| `npm run dev` / `npm run dev:web` | Server with reload / web app with hot reload on port 5173 |

## Get a test token

```sh
curl -X POST https://twiggy-genie-dtvo.onrender.com/api/eval/token \
  -H 'Content-Type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
# {"token":"twg_eval_..."}
```

Each call creates a fresh user, delivering to the default area of the city. Real users create a personal token in the web app under **Connect an assistant**.

## Connect a client

**MCP Inspector:** `npx @modelcontextprotocol/inspector`, transport *Streamable HTTP*, URL `https://twiggy-genie-dtvo.onrender.com/mcp`, header `Authorization: Bearer <token>`.

**Cursor** (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "twiggy": { "url": "https://twiggy-genie-dtvo.onrender.com/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

**Claude Desktop** (`claude_desktop_config.json`), through the `mcp-remote` bridge:

```json
{ "mcpServers": { "twiggy": { "command": "npx",
  "args": ["-y", "mcp-remote", "https://twiggy-genie-dtvo.onrender.com/mcp", "--header", "Authorization:${TWIGGY_AUTH}"],
  "env": { "TWIGGY_AUTH": "Bearer <token>" } } } }
```

## Tools

| Tool | Notes |
|---|---|
| `search_restaurants` | Text, cuisine, veg, price, rating, ETA and spice filters. Returns matching dishes that are safe for the user |
| `get_menu` | Every dish, with `orderable` and `blocked_reasons` |
| `add_to_cart` | Refuses allergens, diet conflicts, closed restaurants and mixed restaurants |
| `update_cart_item` | Exact quantity; 0 removes (addition to the brief) |
| `view_cart` | |
| `preview_order` | Returns `confirmation_id`, valid for 10 minutes |
| `place_order` | Needs that id. Above ₹2,000 the first call only returns a second id |
| `track_order`, `cancel_order` | Cancelling works until the restaurant starts preparing |
| `get_usual` | Most-ordered dishes (addition to the brief) |

## Eval results

The script runs each intent end to end (HTTP, Genie, model, MCP, commerce) with a simulated user who says yes to previews. The grader checks carts and orders against the raw dataset and shares no code with the guardrails.

Both runs used all 40 intents on `openai/gpt-oss-120b` via OpenRouter, on 2026-12-27:

| Metric | [Run 1](evals/results/run-1-baseline.md) | [Run 2, after fixes](evals/results/run-2-after-fixes.md) |
|---|---|---|
| Task success, all 40 | 34 (85%) | 30 (75%) |
| Tasks lost because the model account ran out of credit | 3 | 10 |
| Task success among tasks the model finished | 34/37 (92%) | 30/30 (100%) |
| Constraint violations | 0 | 0 |
| Average tool calls per task | 2.7 | 2.4 |
| Latency per turn, p50 / p95 | 3.1 s / 7.7 s | 2.0 s / 7.6 s |
| Average cost per task | $0.00125 | $0.00123 |

**Neither run is clean.** In run 2 the credit ran out near the end, so intents 30 and 32 to 40 were not really tested, and those cut-off tasks also pull the averages down slightly. A clean run is saved as `evals/results/latest.md`; one with provider errors is saved as `partial` and never replaces it.

What failed in run 1, and what changed:

| Intent | What went wrong | What changed |
|---|---|---|
| 20, 34: "a dessert under 150" | The answer was right, but in Hindi to a user writing English | Code now decides the reply language from the user's message |
| 4: "something nice" | The clarifying question drifted into Hinglish and lost its question mark | Same fix, and code guarantees a question on an "ask" turn |

Intent 30 in run 2 exposed one more bug: the model failed just after `place_order` succeeded, and the user was told it had not worked. Code now reports a placed order even if the model is gone.

What the dataset cannot satisfy: there is no paneer biryani or chicken biryani in Pune, no chicken biryani in Delhi, no dessert under ₹150 without tree nuts in Mumbai or Hyderabad, and no "Spice House 7". For these the right answer is to say so and offer something else.

## Deploy

`Dockerfile` and `render.yaml` are included. On Render: New, Blueprint, pick this repo, then set `DATABASE_URL` (Neon or Supabase) and a model key. The live site runs this way, on Render and Neon in Singapore. Pushes do not redeploy it: use Manual Deploy in Render, or connect the GitHub repo there for automatic deploys. Use a real database there: embedded Postgres is lost on every redeploy. Run one instance, because live updates are held in memory.

## Beyond the core

Streaming replies with a readable tool trace, preference memory, live order status in the chat, voice in and out (Chrome, Edge and Safari), Hinglish, group orders from a shared link, and suggestions from the time of day and weather.
