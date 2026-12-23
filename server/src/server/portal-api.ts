import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'http'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from '../utils/auth'
import { listCharacters, removeCharacter } from '../utils/characters'
import { clientAddress } from '../utils/client-address'
import config from '../utils/config'
import { kaidoEnabled } from '../utils/kaido/client'
import { fileWebReport } from '../utils/kaido/people'
import { MAX_REPORT_LENGTH } from '../utils/portal-types'
import { clearCapturedMagicLinks, listCapturedMagicLinks } from '../utils/test-magic-links'

/**
 * The portal's own HTTP endpoints, served by the custom server alongside
 * Better Auth's and ahead of Next.js.
 *
 * Nothing here writes a character: that goes through the Socket.IO bridge,
 * which is the only place that knows a MUD login succeeded. The one route that
 * reads a request body is the problem report form.
 */
export const PORTAL_API_PREFIX = '/api/portal/'

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
    // Account state must never be served from a cache.
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

/** Resolves the signed-in user from a request's or handshake's cookies. */
export async function resolveSessionUser(headers: IncomingHttpHeaders) {
  try {
    const session = await auth.api.getSession({ headers: fromNodeHeaders(headers) })
    return session?.user ?? null
  } catch (err) {
    console.error('Portal API: failed to read session:', err)
    return null
  }
}

/**
 * The account id behind a set of request headers, or null. The Socket.IO
 * bridge uses this both on the handshake and again whenever it is about to
 * write to the account: signing out deletes the session, and a socket opened
 * before that must not outlive it.
 */
export async function resolveSessionUserId(headers: IncomingHttpHeaders): Promise<string | null> {
  const user = await resolveSessionUser(headers)
  return user?.id ?? null
}

/**
 * Handles a /api/portal/ request. Returns false when the path is not one of
 * ours, so the caller can pass it on to Next.js.
 */
export async function handlePortalApi(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  if (!pathname.startsWith(PORTAL_API_PREFIX)) return false

  const route = pathname.slice(PORTAL_API_PREFIX.length)

  if (route === 'test/magic-links') {
    return handleTestMagicLinks(req, res)
  }

  if (route === 'characters' && req.method === 'GET') {
    const user = await resolveSessionUser(req.headers)
    if (!user) {
      sendJson(res, 401, { error: 'Not signed in' })
      return true
    }
    sendJson(res, 200, {
      email: user.email,
      image: user.image ?? null,
      characters: await listCharacters(user.id),
      max: config.MAX_CHARACTER_LIMIT,
    })
    return true
  }

  if (route === 'reports' && req.method === 'POST') {
    await handleReport(req, res)
    return true
  }

  const character = /^characters\/([^/]+)$/.exec(route)
  if (character && req.method === 'DELETE') {
    const user = await resolveSessionUser(req.headers)
    if (!user) {
      sendJson(res, 401, { error: 'Not signed in' })
      return true
    }
    // Forgets the character here only; the character itself stays in the MUD.
    const removed = await removeCharacter(user.id, decodeURIComponent(character[1]))
    sendJson(res, removed ? 200 : 404, { removed })
    return true
  }

  sendJson(res, 404, { error: 'Not found' })
  return true
}

const MAX_BODY_BYTES = 64 * 1024

/** Reads a JSON body, or null when it is not JSON or is too much of it. */
async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > MAX_BODY_BYTES) return null
    chunks.push(chunk as Buffer)
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Files a report from the form on the page, for guests as well. */
async function handleReport(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!kaidoEnabled) {
    sendJson(res, 404, { error: 'Reports are not set up here.' })
    return
  }
  // A page elsewhere cannot send this type without asking first, so it cannot
  // file reports in the name of somebody who is signed in here.
  if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
    sendJson(res, 415, { error: 'Expected JSON.' })
    return
  }

  const body = await readJsonBody(req)
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  const email = typeof body?.email === 'string' ? body.email.trim() : ''
  if (!text || text.length > MAX_REPORT_LENGTH) {
    sendJson(res, 400, {
      error: `Please describe the problem, in at most ${MAX_REPORT_LENGTH} characters.`,
    })
    return
  }
  if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    sendJson(res, 400, { error: 'That email address does not look right.' })
    return
  }

  const user = await resolveSessionUser(req.headers)
  const result = await fileWebReport({
    text,
    email: email || undefined,
    user,
    address: clientAddress(req.headers, req.socket.remoteAddress),
  })
  if (result.status === 'sent') {
    sendJson(res, 201, { issue: result.issue })
  } else if (result.status === 'limited') {
    sendJson(res, 429, { error: 'That is a lot of reports. Please try again in an hour.' })
  } else {
    sendJson(res, 502, { error: 'Your report could not be sent. Please try again later.' })
  }
}

/**
 * Hands back the magic links the mailer captured instead of sending, so the
 * end-to-end tests can follow one. It exists only under NODE_ENV=test, and
 * answers 404 otherwise so it cannot become a way to read anyone's links.
 */
function handleTestMagicLinks(req: IncomingMessage, res: ServerResponse): boolean {
  if (config.NODE_ENV !== 'test') {
    sendJson(res, 404, { error: 'Not found' })
    return true
  }

  if (req.method === 'DELETE') {
    clearCapturedMagicLinks()
    sendJson(res, 200, { cleared: true })
    return true
  }

  sendJson(res, 200, { emails: listCapturedMagicLinks() })
  return true
}
