import { checkMudServer } from '../mud-server'
import { kaidoEnabled } from './client'
import { errorReporter } from './errors'

/** Long enough for a copyover to have started the new program. */
const CHECK_DELAY_MS = 5000

let checking = false

/** The website tried to reach the game and could not. */
export function noteGameUnreachable(code = 'no answer'): void {
  errorReporter()?.record({
    key: 'website cannot reach the game',
    text: `The website cannot reach the game (${code})`,
  })
}

/**
 * The game closed a connection. That is how a player leaves, and also what a
 * crash looks like from here, so look whether the game is still there. Once,
 * however many connections went at the same time.
 */
export function checkGameAfterClose(): void {
  if (!kaidoEnabled || checking) return
  checking = true
  setTimeout(() => {
    void checkMudServer().then((running) => {
      checking = false
      if (!running) noteGameUnreachable('it closed its connections and is gone')
    })
  }, CHECK_DELAY_MS).unref()
}
