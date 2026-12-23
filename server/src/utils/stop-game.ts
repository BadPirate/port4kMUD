import config from './config'

/** Time for the game to note that it was asked to stop, and exit. */
const STOP_DELAY_MS = 1000

/**
 * Passes a shutdown on to the game.
 *
 * In the container this process is the one that is told to stop, and the game
 * is killed with it. The game cannot tell that from a crash afterwards, and
 * would report one after every deployment. launch.sh sets MUD_PID; without it
 * the game is not ours to stop.
 */
export function stopGameOnShutdown(): void {
  const pid = parseInt(config.MUD_PID || '', 10)
  if (!(pid > 1)) return

  const stop = () => {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // Gone already. If it crashed, its next start will say so.
    }
    setTimeout(() => process.exit(0), STOP_DELAY_MS)
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
