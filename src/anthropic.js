const API_URL = 'https://api.anthropic.com/v1/messages'
const MAX_ATTEMPTS = 6
const BASE_RETRY_DELAY_MS = 1000
const MAX_RETRY_DELAY_MS = 10000

export async function createAnthropicMessage({
  apiKey,
  model,
  system,
  messages,
  tools,
  maxTokens = 4096,
}) {
  let lastError = null

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          system,
          messages,
          tools,
          temperature: 0,
          max_tokens: maxTokens,
        }),
      })

      if (response.ok) {
        return response.json()
      }

      const body = await response.text()
      const error = new Error(
        `Anthropic API error ${response.status}: ${body.slice(0, 2000)}`,
      )

      if (!shouldRetryResponse(response.status) || attempt === MAX_ATTEMPTS) {
        throw error
      }

      lastError = error
      await sleep(getRetryDelayMs(attempt, response.headers.get('retry-after')))
    } catch (error) {
      const normalizedError =
        error instanceof Error ? error : new Error(String(error))

      if (!shouldRetryError(normalizedError) || attempt === MAX_ATTEMPTS) {
        throw normalizedError
      }

      lastError = normalizedError
      await sleep(getRetryDelayMs(attempt))
    }
  }

  throw lastError ?? new Error('Anthropic request failed without an error.')
}

function shouldRetryResponse(status) {
  return status === 429 || status === 529 || status >= 500
}

function shouldRetryError(error) {
  const message = error.message.toLowerCase()
  return (
    message.includes('fetch failed') ||
    message.includes('socket hang up') ||
    message.includes('econnreset') ||
    message.includes('etimedout') ||
    message.includes('network')
  )
}

function getRetryDelayMs(attempt, retryAfterHeader = null) {
  const retryAfterMs = parseRetryAfterMs(retryAfterHeader)
  if (retryAfterMs !== null) {
    return retryAfterMs
  }

  const backoff = Math.min(
    BASE_RETRY_DELAY_MS * 2 ** (attempt - 1),
    MAX_RETRY_DELAY_MS,
  )
  const jitter = Math.floor(Math.random() * 250)
  return backoff + jitter
}

function parseRetryAfterMs(value) {
  if (!value) {
    return null
  }

  const numericSeconds = Number(value)
  if (Number.isFinite(numericSeconds)) {
    return Math.max(0, numericSeconds * 1000)
  }

  const retryAt = Date.parse(value)
  if (Number.isNaN(retryAt)) {
    return null
  }

  return Math.max(0, retryAt - Date.now())
}

function sleep(ms) {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}
