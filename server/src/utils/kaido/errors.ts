import { randomUUID } from 'crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import path from 'path'
import { kaidoEnabled, sendReport, type KaidoReport } from './client'
import { redact, redactLog } from './redact'

/**
 * Reports the server files by itself, about serious errors.
 *
 * One for each kind of error and day, and MAX_PER_DAY in all. The first one of
 * a kind waits SETTLE_MS, so that its count says whether it keeps happening.
 * What comes after is counted into the next day's report, if it is still going
 * on then. All of it is kept in a file, because a restart is exactly when
 * these matter.
 */
export interface ServerError {
  /** Tells kinds apart; the text when absent. */
  key?: string
  text: string
  count?: number
  /** Where in the game: "doing", "zone", "room", "mob", "object". */
  place?: Record<string, string>
  version?: string
  uptimeSeconds?: number
  log?: string[]
}

interface Kind extends ServerError {
  key: string
  /** Since the last report about it. */
  count: number
  firstAt: number
  lastAt: number
  sentOn?: string
  /** A report being sent. Kept as it is, since tries must not differ. */
  sending?: { report: KaidoReport; id: string; tries: number; nextAt: number }
}

interface State {
  day: string
  startedToday: number
  kinds: Record<string, Kind>
}

export const SETTLE_MS = 5 * 60 * 1000
const MAX_PER_DAY = 10
const MAX_TRIES = 5
const RETRY_MS = 10 * 60 * 1000
const FORGET_MS = 30 * 24 * 60 * 60 * 1000
const MAX_KINDS = 200
const LOG_LINES = 20

const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10)
const minuteOf = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`

export function describeDuration(seconds: number): string {
  const minutes = Math.floor(seconds / 60)
  if (minutes < 1) return `${seconds} s`
  const hours = Math.floor(minutes / 60)
  if (hours < 1) return `${minutes} min`
  return hours < 48 ? `${hours} h ${minutes % 60} min` : `${Math.floor(hours / 24)} days`
}

export class ErrorReporter {
  private state: State

  private busy = false

  constructor(
    private readonly file: string,
    private readonly send: typeof sendReport = sendReport,
  ) {
    this.state = this.load()
  }

  /** Counts an error. It is on disk when this returns. */
  record(error: ServerError, now = Date.now()): void {
    const key = redact(error.key ?? error.text).slice(0, 200)
    const known = Object.hasOwn(this.state.kinds, key) ? this.state.kinds[key] : undefined
    const count = error.count ?? 1

    if (known?.count) {
      known.count += count
      known.lastAt = now
    } else {
      if (!known && Object.keys(this.state.kinds).length >= MAX_KINDS) return
      this.state.kinds[key] = {
        key,
        text: redact(error.text),
        place: error.place,
        version: error.version,
        uptimeSeconds: error.uptimeSeconds,
        log: redactLog(error.log ?? []).slice(-LOG_LINES),
        count,
        firstAt: now,
        lastAt: now,
        sentOn: known?.sentOn,
        sending: known?.sending,
      }
    }
    this.save()
  }

  /** Sends what is due. Called every now and then. */
  async tick(now = Date.now()): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      this.startDay(now)
      Object.values(this.state.kinds).forEach((kind) => this.prepare(kind, now))
      // Looked up again each time: record() may replace one while we wait.
      for (const key of Object.keys(this.state.kinds)) {
        await this.trySending(key, now)
      }
    } finally {
      this.busy = false
    }
  }

  private startDay(now: number): void {
    const today = dayOf(now)
    if (this.state.day === today) return
    this.state.day = today
    this.state.startedToday = 0
    Object.values(this.state.kinds).forEach((kind) => {
      if (now - kind.lastAt > FORGET_MS) delete this.state.kinds[kind.key]
    })
    this.save()
  }

  private prepare(kind: Kind, now: number): void {
    const today = dayOf(now)
    const due =
      kind.count > 0 &&
      !kind.sending &&
      kind.sentOn !== today &&
      now - kind.firstAt >= SETTLE_MS &&
      // Leftovers of a day that was reported are no news by themselves.
      (!kind.sentOn || dayOf(kind.lastAt) === today)
    if (!due || this.state.startedToday >= MAX_PER_DAY) return

    kind.sending = { report: buildReport(kind), id: randomUUID(), tries: 0, nextAt: now }
    kind.sentOn = today
    kind.count = 0
    this.state.startedToday += 1
    this.save()
  }

  private async trySending(key: string, now: number): Promise<void> {
    const sending = this.state.kinds[key]?.sending
    if (!sending || sending.nextAt > now) return

    sending.tries += 1
    sending.nextAt = now + RETRY_MS
    this.save()

    const result = await this.send(sending.report, { idempotencyKey: sending.id })
    if (result.ok || result.final || sending.tries >= MAX_TRIES) {
      const kind = this.state.kinds[key]
      if (kind) kind.sending = undefined
      this.save()
    }
    if (result.ok) console.log(`Kaido: reported an error, issue ${result.issue ?? 'unknown'}`)
  }

  private load(): State {
    try {
      const state = JSON.parse(readFileSync(this.file, 'utf8')) as State
      if (state && typeof state.day === 'string' && state.kinds) return state
    } catch {
      // Not there yet, or unreadable: start over.
    }
    return { day: '', startedToday: 0, kinds: {} }
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 })
      writeFileSync(`${this.file}.tmp`, JSON.stringify(this.state), { mode: 0o600 })
      renameSync(`${this.file}.tmp`, this.file)
    } catch (err) {
      console.error('Kaido: could not save the error counts:', (err as Error).message)
    }
  }
}

function buildReport(kind: Kind): KaidoReport {
  const place = Object.entries(kind.place ?? {})
  const lines = [
    `Automatic report by the server: ${kind.text}`,
    '',
    kind.count === 1
      ? `Seen once, at ${minuteOf(kind.firstAt)}.`
      : `Seen ${kind.count} times, from ${minuteOf(kind.firstAt)} to ${minuteOf(kind.lastAt)}.`,
  ]
  if (place.length) {
    lines.push(`Where: ${place.map(([name, value]) => `${name} ${value}`).join(', ')}`)
  }
  if (kind.version) lines.push(`Game version: ${kind.version}`)
  if (kind.uptimeSeconds !== undefined) {
    lines.push(`Running for: ${describeDuration(kind.uptimeSeconds)}`)
  }
  if (kind.log?.length) lines.push('', 'The log before it:', ...kind.log.map((line) => `  ${line}`))

  return {
    reporter: 'agent:port4k-server',
    text: lines.join('\n'),
    metadata: {
      source: 'agent',
      kind: 'error',
      count: kind.count,
      ...kind.place,
      ...(kind.version && { gameVersion: kind.version }),
      ...(kind.uptimeSeconds !== undefined && { uptimeSeconds: kind.uptimeSeconds }),
    },
  }
}

/** Where the game leaves its reports; REPORT_DIR in mud/src/reports.c. */
export const REPORT_DIR = path.resolve(process.cwd(), '..', 'mud', 'lib', 'etc', 'reports')

let shared: ErrorReporter | null = null

/** The one that counts for this server. Null while reports are off. */
export function errorReporter(): ErrorReporter | null {
  if (!kaidoEnabled) return null
  shared ??= new ErrorReporter(path.join(REPORT_DIR, 'errors.json'))
  return shared
}
