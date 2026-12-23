import { randomUUID } from 'crypto'
import config from '../config'
import { sendReport } from './client'
import { RateLimiter } from './rate-limit'

/** What came of somebody's report. */
export type FileResult = { status: 'sent'; issue: string | null } | { status: 'limited' | 'failed' }

const HOUR_MS = 60 * 60 * 1000

const perPerson = new RateLimiter(5, HOUR_MS)
/**
 * Every guest together. A guest is told apart by an address, which is easily
 * changed, and all reports share what one key may send.
 */
const allGuests = new RateLimiter(30, HOUR_MS)

/** Keeps line breaks and tabs, and drops every other control character. */
export function cleanText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
}

export interface GameReport {
  kind: string
  playerId: string
  name: string
  level: number
  room: number
  version: string
  text: string
}

/** Files what a player typed after bug, idea or typo. */
export async function fileGameReport(report: GameReport): Promise<FileResult> {
  const key = `player:${report.playerId}`
  if (!perPerson.take(key)) return { status: 'limited' }

  const sent = await sendReport({
    reporter: `mud-player-${report.playerId}`,
    text: cleanText(report.text),
    metadata: {
      source: 'game',
      kind: report.kind,
      character: report.name,
      level: report.level,
      room: report.room,
      gameVersion: report.version,
    },
  })
  if (!sent.ok) {
    perPerson.giveBack(key)
    return { status: 'failed' }
  }
  return { status: 'sent', issue: sent.issue }
}

export interface WebReport {
  text: string
  email?: string
  user: { id: string; email: string; emailVerified: boolean } | null
  /** Only to limit guests; it is never sent. */
  address: string
}

/** Files what somebody wrote in the form on the website. */
export async function fileWebReport({
  text,
  email,
  user,
  address,
}: WebReport): Promise<FileResult> {
  const key = user ? `user:${user.id}` : `guest:${address}`
  if (!perPerson.take(key)) return { status: 'limited' }
  if (!user && !allGuests.take('all')) {
    perPerson.giveBack(key)
    return { status: 'limited' }
  }

  const sent = await sendReport(
    {
      reporter: user ? `web-user-${user.id}` : `web-guest-${randomUUID()}`,
      text: cleanText(text),
      ...(email && {
        email,
        // Signing in is following a link sent there, so that one is confirmed.
        // Anything else is only what somebody typed.
        emailTrusted: Boolean(
          user?.emailVerified && user.email.toLowerCase() === email.toLowerCase(),
        ),
      }),
      metadata: {
        source: 'website',
        signedIn: Boolean(user),
        siteVersion: config.NEXT_PUBLIC_APP_VERSION,
      },
    },
    // Somebody is watching a spinner, and a proxy may be counting too.
    { deadlineMs: 25000 },
  )
  if (!sent.ok) {
    perPerson.giveBack(key)
    if (!user) allGuests.giveBack('all')
    return { status: 'failed' }
  }
  return { status: 'sent', issue: sent.issue }
}
