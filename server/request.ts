import { setTimeout as sleep } from 'node:timers/promises'

/** Refusal decided by this service, sent to the browser with its status. */
export class HttpError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** Error answered by Commerce Layer or Printful. */
export class ApiError extends HttpError {}

interface RequestOptions {
  method?: string
  headers?: Record<string, string>
  body?: unknown
}

/** JSON request to Commerce Layer or Printful that waits and retries when rate limited. */
export async function request(url: string, { method, headers, body }: RequestOptions = {}): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    if (response.status === 429 && attempt < 8) {
      await response.body?.cancel()
      await sleep((Number(response.headers.get('retry-after')) || 10) * 1000)
      continue
    }
    const text = await response.text()
    if (!response.ok) {
      throw new ApiError(response.status, `${new URL(url).host} answered ${response.status}: ${errorDetail(text)}`)
    }
    return text ? JSON.parse(text) : null
  }
}

function errorDetail(text: string): string {
  try {
    const body = JSON.parse(text)
    // Commerce Layer sends `errors`, Printful sends a string `result`
    return body.errors?.map((error: any) => error.detail ?? error.title).join(', ') ?? String(body.result ?? 'no detail')
  } catch {
    return 'no detail'
  }
}
