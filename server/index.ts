import { llmFromEnv } from './agent/llm.ts'
import { createApp } from './app.ts'
import { config } from './config.ts'
import { openDb } from './db.ts'

const db = await openDb()
const llm = llmFromEnv()
const { app, orders } = await createApp(db, { llm, mcpUrl: () => `http://127.0.0.1:${config.port}/mcp` })
const timer = orders.startSimulator()

const server = app.listen(config.port, () => {
  console.log(`Twiggy on http://localhost:${config.port}  MCP at /mcp  database: ${config.databaseUrl ? 'Postgres' : 'PGlite'}`)
  console.log(llm ? `Genie uses ${llm.name}/${llm.model}` : 'Genie is off: set GEMINI_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY or LLM_BASE_URL')
})

for (const sig of ['SIGINT', 'SIGTERM'] as const)
  process.once(sig, () => {
    clearInterval(timer)
    server.closeAllConnections()
    server.close(async () => { await db.close(); process.exit(0) })
  })
