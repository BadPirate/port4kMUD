import type { IncomingHttpHeaders } from 'http'

/**
 * The address a browser connected from, taking the proxy's word for it: a
 * deployment is always behind one. Empty when nothing is known.
 */
export function clientAddress(headers: IncomingHttpHeaders, peer: string | undefined): string {
  const forwarded = headers['x-forwarded-for']
  const firstHop = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim()
  // Node reports IPv4 peers on a dual-stack listener as ::ffff:1.2.3.4
  return (firstHop || peer || '').replace(/^::ffff:/i, '')
}
