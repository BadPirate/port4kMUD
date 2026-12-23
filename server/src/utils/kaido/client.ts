import { randomUUID } from 'crypto'
import config from '../config'

/**
 * Sends reports to Kaido, the support system. Every report goes through
 * sendReport: from the game, from the website, and the automatic ones.
 *
 * The API is described in docs/intake-api.md of kaperkunde/kaido.
 */
export interface KaidoReport {
  /** A stable id for whoever reports. Never an address or a name. */
  reporter: string
  text: string
  email?: string
  /** Only for an address this portal has confirmed itself. */
  emailTrusted?: boolean
  metadata?: Record<string, string | number | boolean>
}

export type SendResult =
  | { ok: true; issue: string | null }
  /** `final`: sending the same again would fail the same way. */
  | { ok: false; final: boolean }

const MAX_TEXT = 10000
const TRIES = 3
const TRY_TIMEOUT_MS = 10000

/** https only, so the key cannot be read on the way; this machine excepted. */
function parseEndpoint(url: string | undefined): string | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) return null
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/api/v1/reports`
  } catch {
    return null
  }
}

const endpoint = parseEndpoint(config.KAIDO_URL)
const apiKey = config.KAIDO_API_KEY

/** Whether reports can be sent at all. Without it, the form is not shown. */
export const kaidoEnabled = Boolean(endpoint && apiKey)

export function checkKaidoConfiguration(): void {
  if (kaidoEnabled) return
  if (config.KAIDO_URL || config.KAIDO_API_KEY) {
    console.warn(
      'Kaido: reports are off. KAIDO_URL (an https address) and KAIDO_API_KEY must both be set.',
    )
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function retryAfterMs(response: Response): number | null {
  const seconds = Number(response.headers.get('retry-after'))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
}

/**
 * Sends one report, trying again within `deadlineMs` when that can help. The
 * key makes Kaido store it once, however often it is tried.
 */
export async function sendReport(
  report: KaidoReport,
  { deadlineMs = 40000, idempotencyKey = randomUUID() as string } = {},
): Promise<SendResult> {
  if (!endpoint || !apiKey) return { ok: false, final: true }

  const giveUpAt = Date.now() + deadlineMs
  const body = JSON.stringify({ ...report, text: report.text.slice(0, MAX_TEXT) })

  for (let attempt = 1; ; attempt += 1) {
    let wait = attempt * 2000

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body,
        // A redirect would take the key somewhere else.
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.max(1, Math.min(TRY_TIMEOUT_MS, giveUpAt - Date.now()))),
      })

      if (response.ok) {
        const answer = (await response.json().catch(() => null)) as { issue?: unknown } | null
        const issue = String(answer?.issue ?? '')
        return { ok: true, issue: /^\d{1,12}$/.test(issue) ? issue : null }
      }

      if (response.status !== 429 && response.status < 500) {
        const hint =
          response.status === 403 ? ' (does this app accept anonymous reports in Kaido?)' : ''
        console.error(`Kaido: refused a report with ${response.status}${hint}`)
        return { ok: false, final: true }
      }
      console.warn(`Kaido: answered ${response.status}, attempt ${attempt}`)
      wait = retryAfterMs(response) ?? wait
    } catch (err) {
      console.warn(`Kaido: could not be reached, attempt ${attempt}:`, (err as Error).name)
    }

    if (attempt >= TRIES || Date.now() + wait >= giveUpAt) return { ok: false, final: false }
    await sleep(wait)
  }
}
