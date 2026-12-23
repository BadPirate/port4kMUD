/**
 * @jest-environment node
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'
import type { KaidoReport, SendResult } from '../src/utils/kaido/client'
import { ErrorReporter, SETTLE_MS } from '../src/utils/kaido/errors'
import { GameSpool } from '../src/utils/kaido/game-spool'
import { redact, redactLog } from '../src/utils/kaido/redact'

const NOON = Date.parse('2026-12-23T12:00:00Z')
const DAY = 24 * 60 * 60 * 1000

let dir: string
let sent: KaidoReport[]
let result: SendResult

const send = async (report: KaidoReport) => {
  sent.push(report)
  return result
}
const reporter = () => new ErrorReporter(path.join(dir, 'errors.json'), send)

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'port4k-reports-'))
  sent = []
  result = { ok: true, issue: '9' }
  jest.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('ErrorReporter', () => {
  it('sends one report a day for a kind of error, with a count', async () => {
    const errors = reporter()
    errors.record({ key: 'k', text: 'It broke', count: 3 }, NOON)
    errors.record({ key: 'k', text: 'It broke', count: 4 }, NOON + 1000)

    await errors.tick(NOON + 2000)
    expect(sent).toHaveLength(0)

    await errors.tick(NOON + SETTLE_MS)
    expect(sent).toHaveLength(1)
    expect(sent[0].text).toContain('Seen 7 times')
    expect(sent[0].metadata).toMatchObject({ source: 'agent', count: 7 })

    errors.record({ key: 'k', text: 'It broke', count: 50 }, NOON + SETTLE_MS + 1)
    await errors.tick(NOON + 3 * SETTLE_MS)
    expect(sent).toHaveLength(1)

    // The next day it is only news if it happens again.
    await errors.tick(NOON + DAY)
    expect(sent).toHaveLength(1)
    errors.record({ key: 'k', text: 'It broke' }, NOON + DAY)
    await errors.tick(NOON + DAY + SETTLE_MS)
    expect(sent).toHaveLength(2)
    expect(sent[1].text).toContain('Seen 51 times')
  })

  it('sends at most ten a day, also over a restart', async () => {
    const errors = reporter()
    for (let i = 0; i < 8; i += 1) errors.record({ key: `a${i}`, text: 'x' }, NOON)
    await errors.tick(NOON + SETTLE_MS)
    expect(sent).toHaveLength(8)

    const restarted = reporter()
    for (let i = 0; i < 8; i += 1) restarted.record({ key: `b${i}`, text: 'x' }, NOON)
    await restarted.tick(NOON + SETTLE_MS)
    await restarted.tick(NOON + 2 * SETTLE_MS)
    expect(sent).toHaveLength(10)
  })

  it('sends the same again after a failure, and gives up in the end', async () => {
    result = { ok: false, final: false }
    const errors = reporter()
    errors.record({ key: 'k', text: 'x' }, NOON)
    for (let i = 0; i < 20; i += 1) {
      errors.record({ key: 'k', text: 'x' }, NOON + i)
      await errors.tick(NOON + SETTLE_MS + i * 10 * 60 * 1000)
    }
    expect(sent).toHaveLength(5)
    expect(new Set(sent.map((report) => report.text)).size).toBe(1)
  })
})

describe('redact', () => {
  it('keeps only log lines known to be harmless', () => {
    expect(
      redactLog([
        'Entering game loop.',
        'Rask [host.example.com] has connected.',
        '(GC) Zod forced Rask to say my password is hunter2',
        'Bad PW: Rask [10.0.0.1]',
        'OLC: Zod edits room 3001',
        'the guard (#3060): Attempting to call non-existing mob func',
        'SYSERR: Char is already equipped: Rask, a sword',
        'Zod used set file Rask passwd hunter2',
      ]),
    ).toEqual([
      'Entering game loop.',
      '(3 lines left out)',
      'OLC: (somebody) edits room 3001',
      'the guard (#3060): Attempting to call non-existing mob func',
      'SYSERR: Char is already equipped: (player), a sword',
      '(1 line left out)',
    ])
  })

  it('takes addresses, passwords and names out of an error', () => {
    expect(redact('SYSERR: OPENING OBJECT FILE plrobjs/P-T/rask.objs (4): Denied')).toBe(
      'SYSERR: OPENING OBJECT FILE plrobjs/P-T/(player) (4): Denied',
    )
    expect(redact('from 10.1.2.3 and ::ffff:1:2:3 or a@b.org, password: x1')).toBe(
      'from (address) and (address) or (address), password: (left out)',
    )
    expect(redact('SYSERR: zone #30, line 12 at 10:20:30')).toBe(
      'SYSERR: zone #30, line 12 at 10:20:30',
    )
  })
})

describe('GameSpool', () => {
  const write = (name: string, content: string) => writeFileSync(path.join(dir, name), content)
  const read = (name: string) => readFileSync(path.join(dir, name), 'utf8')
  const PLAYER =
    'type: idea\nplayer: 7\nname: Rask\nlevel: 3\nroom: 3001\nversion: v\nuptime: 5\n\n' +
    'a: b\n\nc\n'

  it('files what a player wrote and leaves the answer', async () => {
    const file = jest.fn(async () => ({ status: 'sent' as const, issue: '42' }))
    write('player-1-2-3.req', PLAYER)
    await new GameSpool(dir, reporter(), file).collect()

    expect(file).toHaveBeenCalledWith({
      kind: 'idea',
      playerId: '7',
      name: 'Rask',
      level: 3,
      room: 3001,
      version: 'v',
      text: 'a: b\n\nc',
    })
    expect(read('player-1-2-3.res')).toBe('ok 42\n')
    expect(readdirSync(dir)).toEqual(['player-1-2-3.res'])
  })

  it('says so when it could not be sent, and after a restart in the middle', async () => {
    write('player-1.req', PLAYER)
    write('player-2.work', PLAYER)
    const spool = new GameSpool(dir, reporter(), async () => ({ status: 'failed' }))
    await spool.start()
    await spool.collect()
    expect(read('player-1.res')).toBe('failed\n')
    expect(read('player-2.res')).toBe('failed\n')
    expect(existsSync(path.join(dir, 'player-2.work'))).toBe(false)
  })

  it('turns errors and crashes into reports, with where they happened', async () => {
    const errors = reporter()
    write(
      'error-0.req',
      'type: error\ncount: 5\nkey: SYSERR: bad room #\nerror: SYSERR: bad room #12\n' +
        'version: v1\nuptime: 7260\ndoing: reset_zone\nzone: 30\nroom: 3001\nmob: 3060\n\n' +
        'Entering game loop.\nRask has quit the game.\n',
    )
    write(
      'crash-100.req',
      'type: crash\ncount: 1\nstarted: 100\nlast-active: 160\nversion: v1\nuptime: 60\n' +
        'doing: mobile_activity\nroom: 3014\nmob: 3010\n\nNo connections.  Going to sleep.\n',
    )
    await new GameSpool(dir, errors).collect()
    await errors.tick(Date.now() + SETTLE_MS)

    const texts = sent.map((report) => report.text).sort()
    expect(texts).toHaveLength(2)
    expect(texts[0]).toContain('SYSERR: bad room #12')
    expect(texts[0]).toContain('Seen 5 times')
    expect(texts[0]).toContain('doing reset_zone, zone 30, room 3001, mob 3060')
    expect(texts[0]).toContain('Running for: 2 h 1 min')
    expect(texts[0]).not.toContain('Rask')
    expect(texts[1]).toContain('without being shut down')
    expect(texts[1]).toContain('mob 3010')
    expect(readdirSync(dir)).toEqual(['errors.json'])
  })
})
