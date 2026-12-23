/**
 * @jest-environment node
 */
import { createServer, type IncomingMessage, type Server } from 'http'
import type { AddressInfo } from 'net'
import fetchMock from 'jest-fetch-mock'

/** A stand-in for Kaido that gives the answers it is told to, in turn. */
interface Received {
  headers: IncomingMessage['headers']
  url?: string
  body: Record<string, unknown>
}
const received: Received[] = []
let answers: { status: number; body?: unknown; headers?: Record<string, string> }[] = []
let server: Server

type Client = typeof import('../src/utils/kaido/client')
type People = typeof import('../src/utils/kaido/people')

/** config reads the environment once, so each setting needs fresh modules. */
async function load(url: string | undefined, key: string | undefined): Promise<Client & People> {
  jest.resetModules()
  /* eslint-disable no-restricted-syntax */
  if (url === undefined) delete process.env.KAIDO_URL
  else process.env.KAIDO_URL = url
  if (key === undefined) delete process.env.KAIDO_API_KEY
  else process.env.KAIDO_API_KEY = key
  /* eslint-enable no-restricted-syntax */
  return {
    ...(await import('../src/utils/kaido/client')),
    ...(await import('../src/utils/kaido/people')),
  }
}

const address = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`

beforeAll(async () => {
  // These tests are about real requests.
  fetchMock.disableMocks()
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', () => {
      received.push({ headers: req.headers, url: req.url, body: JSON.parse(raw) })
      const { status, body, headers } = answers.shift() ?? { status: 201, body: { issue: 123 } }
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
      res.end(JSON.stringify(body ?? {}))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

afterAll(() => new Promise((resolve) => server.close(resolve)))

beforeEach(() => {
  received.length = 0
  answers = []
  jest.spyOn(console, 'warn').mockImplementation(() => undefined)
  jest.spyOn(console, 'error').mockImplementation(() => undefined)
})

describe('sendReport', () => {
  it('sends the report with the key and answers with the issue number', async () => {
    const { sendReport } = await load(`${address()}/`, 'k1')
    const result = await sendReport({ reporter: 'r', text: 'Broken' })

    expect(result).toEqual({ ok: true, issue: '123' })
    expect(received[0].url).toBe('/api/v1/reports')
    expect(received[0].headers.authorization).toBe('Bearer k1')
    expect(received[0].body).toEqual({ reporter: 'r', text: 'Broken' })
  })

  it('tries again after a server error, with the same idempotency key', async () => {
    const { sendReport } = await load(address(), 'k1')
    answers = [{ status: 503, headers: { 'Retry-After': '1' } }]

    expect((await sendReport({ reporter: 'r', text: 't' })).ok).toBe(true)
    expect(received).toHaveLength(2)
    expect(received[0].headers['idempotency-key']).toBeTruthy()
    expect(received[1].headers['idempotency-key']).toBe(received[0].headers['idempotency-key'])
  })

  it('does not wait longer than it was given', async () => {
    const { sendReport } = await load(address(), 'k1')
    answers = [{ status: 429, headers: { 'Retry-After': '60' } }]

    const result = await sendReport({ reporter: 'r', text: 't' }, { deadlineMs: 5000 })
    expect(result).toEqual({ ok: false, final: false })
    expect(received).toHaveLength(1)
  })

  it.each([400, 403, 302])('does not try again after a %d', async (status) => {
    const { sendReport } = await load(address(), 'k1')
    answers = [{ status, headers: status === 302 ? { Location: `${address()}/elsewhere` } : {} }]

    expect(await sendReport({ reporter: 'r', text: 't' })).toEqual({ ok: false, final: true })
    expect(received).toHaveLength(1)
  })

  it.each([
    [undefined, 'k1'],
    ['https://kaido.example.com', undefined],
    ['http://kaido.example.com', 'k1'],
    ['not a url', 'k1'],
  ])('is off with the address %s and the key %s', async (url, key) => {
    const { kaidoEnabled, sendReport } = await load(url, key)
    expect(kaidoEnabled).toBe(false)
    expect(await sendReport({ reporter: 'r', text: 't' })).toEqual({ ok: false, final: true })
  })
})

describe('reports by people', () => {
  const guest = { user: null, address: '203.0.113.9' }
  const user = { id: 'u1', email: 'Sam@example.org', emailVerified: true }

  it('sends the character along, and lets each player send five an hour', async () => {
    const { fileGameReport } = await load(address(), 'k1')
    const report = {
      kind: 'bug',
      playerId: '7',
      name: 'Rask',
      level: 12,
      room: 3001,
      version: 'v',
      text: 'The door\u0007 is stuck',
    }
    expect(await fileGameReport(report)).toEqual({ status: 'sent', issue: '123' })
    expect(received[0].body).toEqual({
      reporter: 'mud-player-7',
      text: 'The door is stuck',
      metadata: {
        source: 'game',
        kind: 'bug',
        character: 'Rask',
        level: 12,
        room: 3001,
        gameVersion: 'v',
      },
    })

    for (let i = 0; i < 4; i += 1) await fileGameReport(report)
    expect(await fileGameReport(report)).toEqual({ status: 'limited' })
    expect((await fileGameReport({ ...report, playerId: '8' })).status).toBe('sent')
    expect(received).toHaveLength(6)
  })

  it('never sends the address of a guest, nor trusts what they typed', async () => {
    const { fileWebReport } = await load(address(), 'k1')
    await fileWebReport({ ...guest, text: 'Hello' })
    await fileWebReport({ ...guest, text: 'Hello', email: 'sam@example.org' })

    expect(JSON.stringify(received)).not.toContain('203.0.113.9')
    expect(received[0].body).not.toHaveProperty('email')
    expect(received[1].body).toMatchObject({ email: 'sam@example.org', emailTrusted: false })
  })

  it('trusts only the address somebody signed in with', async () => {
    const { fileWebReport } = await load(address(), 'k1')
    await fileWebReport({ user, address: '', text: 'a', email: 'sam@example.org' })
    await fileWebReport({ user, address: '', text: 'b', email: 'other@example.org' })

    expect(received[0].body).toMatchObject({ reporter: 'web-user-u1', emailTrusted: true })
    expect(received[1].body).toMatchObject({ emailTrusted: false })
  })

  it('does not count a report that could not be sent', async () => {
    const { fileWebReport } = await load(address(), 'k1')
    answers = Array.from({ length: 6 }, () => ({ status: 400 }))
    for (let i = 0; i < 6; i += 1) {
      expect(await fileWebReport({ ...guest, text: 'x' })).toEqual({ status: 'failed' })
    }
  })
})
