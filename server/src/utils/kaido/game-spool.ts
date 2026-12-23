import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'fs/promises'
import path from 'path'
import { kaidoEnabled } from './client'
import { errorReporter, REPORT_DIR, type ErrorReporter } from './errors'
import { fileGameReport, type FileResult } from './people'

/**
 * Collects the reports the game leaves on disk (mud/src/reports.c), and leaves
 * the answer to a player's beside it.
 *
 * NAME.req is a report. It is renamed to NAME.work before it is sent, because
 * the game takes a .req back when nobody comes for it in time, and tells the
 * player so. NAME.res is the answer: "ok 123", "ok", "limited" or "failed".
 */
const POLL_MS = 1000
const TICK_MS = 30 * 1000
/** Older than this, sending could take longer than the game waits. */
const TOO_LATE_MS = 30 * 1000
const STALE_ANSWER_MS = 10 * 60 * 1000

export interface SpoolFile {
  fields: Record<string, string>
  body: string
}

export function parseSpoolFile(content: string): SpoolFile {
  const end = content.indexOf('\n\n')
  const head = end === -1 ? content : content.slice(0, end)
  const fields: Record<string, string> = Object.create(null)
  head.split('\n').forEach((line) => {
    const colon = line.indexOf(': ')
    if (colon > 0) fields[line.slice(0, colon)] = line.slice(colon + 2)
  })
  return { fields, body: end === -1 ? '' : content.slice(end + 2).replace(/\n$/, '') }
}

function placeOf(fields: Record<string, string>): Record<string, string> {
  const place: Record<string, string> = {}
  for (const name of ['doing', 'zone', 'room', 'mob', 'object']) {
    if (fields[name]) place[name] = fields[name]
  }
  return place
}

function recordGameError({ fields, body }: SpoolFile, errors: ErrorReporter): void {
  const crashed = fields.type === 'crash'
  const lastActive = Number(fields['last-active'])
  errors.record({
    // Crashes in different places are different problems.
    key: crashed ? `the game crashed: ${fields.doing?.replace(/\d+/g, '#')}` : fields.key,
    text: crashed
      ? 'The game stopped without being shut down (a crash, or it was killed)' +
        (lastActive > 0 ? `; last active ${new Date(lastActive * 1000).toISOString()}` : '')
      : fields.error || 'unknown error',
    count: Number(fields.count) || 1,
    place: placeOf(fields),
    version: fields.version,
    uptimeSeconds: Number(fields.uptime) || 0,
    log: body.split('\n'),
  })
}

function answerFor(result: FileResult): string {
  if (result.status !== 'sent') return result.status
  return result.issue ? `ok ${result.issue}` : 'ok'
}

export class GameSpool {
  constructor(
    private readonly dir: string,
    private readonly errors: ErrorReporter,
    private readonly file: typeof fileGameReport = fileGameReport,
  ) {}

  /** Tidies up after a run of this server that ended in the middle. */
  async start(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    for (const name of await readdir(this.dir)) {
      if (!name.endsWith('.work')) continue
      const id = name.slice(0, -'.work'.length)
      if (id.startsWith('player-')) {
        // It may have been sent or not; the player has it in the game's file.
        await this.answer(id, 'failed')
        await unlink(this.path(id, '.work'))
      } else {
        await rename(this.path(id, '.work'), this.path(id, '.req'))
      }
    }
  }

  /** Takes everything that is waiting. Resolves when all of it is dealt with. */
  async collect(): Promise<void> {
    const names = await readdir(this.dir)
    await Promise.all(
      names.map(async (name) => {
        const match = /^((?:player|error|crash)-[\d-]+)\.(req|res)$/.exec(name)
        if (!match) return
        try {
          if (match[2] === 'req') await this.take(match[1])
          else await this.dropStaleAnswer(match[1])
        } catch (err) {
          // The game took it back at the same moment, which is fine.
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.error(`Kaido: could not handle ${name}:`, (err as Error).message)
          }
        }
      }),
    )
  }

  private async take(id: string): Promise<void> {
    const work = this.path(id, '.work')
    const { mtimeMs } = await stat(this.path(id, '.req'))
    await rename(this.path(id, '.req'), work)
    const report = parseSpoolFile(await readFile(work, 'latin1'))

    if (id.startsWith('player-')) {
      const { fields, body } = report
      const answer =
        Date.now() - mtimeMs > TOO_LATE_MS
          ? 'failed'
          : answerFor(
              await this.file({
                kind: fields.type,
                playerId: fields.player,
                name: fields.name,
                level: Number(fields.level),
                room: Number(fields.room),
                version: fields.version,
                text: body,
              }),
            )
      await this.answer(id, answer)
    } else {
      recordGameError(report, this.errors)
    }
    await unlink(work)
  }

  private async answer(id: string, answer: string): Promise<void> {
    await writeFile(this.path(id, '.res.tmp'), `${answer}\n`, { mode: 0o600 })
    await rename(this.path(id, '.res.tmp'), this.path(id, '.res'))
  }

  /** The game restarted before it could read this one. */
  private async dropStaleAnswer(id: string): Promise<void> {
    const file = this.path(id, '.res')
    const { mtimeMs } = await stat(file)
    if (Date.now() - mtimeMs > STALE_ANSWER_MS) await unlink(file)
  }

  private path(id: string, extension: string): string {
    return path.join(this.dir, `${id}${extension}`)
  }
}

/** Starts collecting and sending, if reports are configured. */
export async function startGameReports(): Promise<void> {
  const errors = errorReporter()
  if (!kaidoEnabled || !errors) return

  const spool = new GameSpool(REPORT_DIR, errors)
  await spool.start()

  // Not waited for, so that one slow report does not hold up the next: every
  // file is renamed when it is taken, and so is taken once.
  setInterval(() => {
    spool.collect().catch((err) => console.error('Kaido: could not read reports:', err.message))
  }, POLL_MS).unref()
  setInterval(() => {
    errors.tick().catch((err) => console.error('Kaido: could not send errors:', err.message))
  }, TICK_MS).unref()
}
