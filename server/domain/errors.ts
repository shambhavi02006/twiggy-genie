/** An expected, explainable failure. `code` is stable; `message` is safe to show users and models. */
export class DomainError extends Error {
  code: string
  status: number
  details?: Record<string, unknown>
  constructor(code: string, message: string, details?: Record<string, unknown>, status = 422) {
    super(message)
    this.code = code
    this.details = details
    this.status = status
  }
}
