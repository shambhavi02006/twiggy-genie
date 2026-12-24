import OpenAI from 'openai'

/** Any OpenAI-compatible endpoint works. Prices are USD per 1M tokens, checked on 2026-12-23. */
const PROVIDERS = [
  { key: 'GEMINI_API_KEY', name: 'gemini', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/', model: 'gemini-3.8-flash' },
  { key: 'GROQ_API_KEY', name: 'groq', baseURL: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' },
  { key: 'OPENROUTER_API_KEY', name: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', model: 'openai/gpt-oss-120b' },
]
const PRICES: Record<string, [number, number]> = {
  'gemini:gemini-3.8-flash': [0.75, 3.75], // Google lists 1.50 / 7.50 from 2027-01-01
  'gemini:gemini-3.5-flash-lite': [0.3, 2.5],
  'groq:openai/gpt-oss-120b': [0.33, 0.71],
  'groq:openai/gpt-oss-20b': [0.17, 0.36],
}

export type Message = OpenAI.Chat.ChatCompletionMessageParam
export type Tool = OpenAI.Chat.ChatCompletionTool
export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface Completion { text: string; toolCalls: ToolCall[]; usage: { input: number; output: number } }

export interface Llm {
  name: string
  model: string
  /** USD, or null when the price of this model is unknown. */
  cost(usage: { input: number; output: number }): number | null
  complete(messages: Message[], tools: Tool[], onText: (delta: string) => void, signal?: AbortSignal): Promise<Completion>
}

export function llmFromEnv(env = process.env): Llm | null {
  const preset = PROVIDERS.find((p) => env[p.key])
  const custom = env.LLM_BASE_URL ? { name: 'custom', baseURL: env.LLM_BASE_URL, model: '' } : undefined
  const chosen = custom ?? preset
  if (!chosen) return null
  const model = env.LLM_MODEL || chosen.model
  if (!model) throw new Error('Set LLM_MODEL when using LLM_BASE_URL.')
  const client = new OpenAI({
    baseURL: chosen.baseURL, apiKey: custom ? env.LLM_API_KEY || 'none' : env[preset!.key],
    maxRetries: 5, timeout: 120_000,
  })
  const price: [number, number] | undefined = env.LLM_PRICE_IN && env.LLM_PRICE_OUT
    ? [Number(env.LLM_PRICE_IN), Number(env.LLM_PRICE_OUT)] : PRICES[`${chosen.name}:${model}`]

  return {
    name: chosen.name, model,
    cost: (u) => (price ? (u.input * price[0] + u.output * price[1]) / 1e6 : null),
    async complete(messages, tools, onText, signal) {
      const stream = await client.chat.completions.create({
        model, messages, stream: true, stream_options: { include_usage: true },
        ...(tools.length && { tools }),
      }, { signal })
      let text = ''
      const calls: any[] = []
      const usage = { input: 0, output: 0 }
      for await (const chunk of stream) {
        // Some providers repeat running totals on every chunk, so keep the last one.
        if (chunk.usage) Object.assign(usage, { input: chunk.usage.prompt_tokens, output: chunk.usage.completion_tokens })
        const delta = chunk.choices[0]?.delta
        if (delta?.content) { text += delta.content; onText(delta.content) }
        for (const part of delta?.tool_calls ?? []) {
          // Keep unknown fields: Gemini attaches a thought signature that must be sent back.
          const { index, function: fn, ...rest } = part
          const i = index ?? calls.length
          const call = (calls[i] ??= { type: 'function', function: { name: '', arguments: '' } })
          for (const [k, v] of Object.entries(rest)) if (v) call[k] = v
          if (fn?.name) call.function.name += fn.name
          if (fn?.arguments) call.function.arguments += fn.arguments
        }
      }
      const toolCalls = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }))
      return { text, toolCalls, usage }
    },
  }
}
