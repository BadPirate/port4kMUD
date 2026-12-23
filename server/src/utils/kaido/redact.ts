/**
 * What of the game's log may leave this machine.
 *
 * The log names players and the addresses they come from, and a few lines hold
 * what somebody typed. So this is a list of the lines that may be sent, not of
 * those that may not: a line added to the game later stays here until somebody
 * has looked at it.
 */
const ALLOWED: RegExp[] = [
  /^SYSERR/,
  // Starting and stopping (main, init_game, boot_db and boot_world).
  /^(Boot db --|Loading |Renumbering |Reading |Generating |Checking |Assigning |Sorting |Booting )/,
  /^(Resetting |Auction system reset|Finding player limit|Opening mother connection)/,
  /^\s+(Mobiles|Shopkeepers|Objects|Rooms|Spells)\.$/,
  /^\s+(Current Gametime: |\d+ players in database|\d+ bytes read|Mail (file read|boot failed))/,
  /^(Signal trapping|Entering game loop|Closing all sockets|Rebooting|Normal termination)/,
  /^(Received SIGHUP|Copyover recovery initiated|Saved everybody|Copyover file not found|Quick boot mode)/,
  /^(House control file does not exist|Mail file non-existant|No playerfile|Done\.$)/,
  // Running.
  /^(No connections\. {2}Going to sleep|New connection\. {2}Waking up|Waking up to process)/,
  /^(nusage: |rusage: |Warning: Missed more than|EOF on socket read)/,
  /^process_(input|output): /,
  // Things that are wrong, but not enough so for a SYSERR.
  /^(Error in |Illegal |Extra operands|Raise MAX_SHOP_OBJ|Had \d+ incorrect|Affecting total )/,
  /^(Arena_end called|Bad value set|Bummer dude|Non-exsistant|Portal with|error )/,
  /^(MOB_SPEC flag cleared|\d+ mobs had MOB_SPEC|file listed in index not found)/,
  /\(#-?\d+\): Attempting to call non-existing mob func$/,
]

/** Lines that say something useful once the name is out of them. */
const WITHOUT_NAME: [RegExp, string][] = [
  [
    /^OLC: \S+ (edits|saves rooms|saves zone|saves objects|saves mobs|saves shops|creates)/,
    'OLC: (somebody) $1',
  ],
  [/^\(GC\) \S+ (reset (entire world|zone \d+))\b.*$/, '(GC) (somebody) $1'],
  [/^\(GC\) (Shutdown|Reboot) by .*$/, '(GC) $1'],
  [/^.* hit death trap (#-?\d+).*$/, '(somebody) hit death trap $1'],
]

/** Takes addresses, passwords and players' names out of an error's text. */
export function redact(text: string): string {
  return (
    text
      .replace(/[^\s@<>'"]+@[^\s@<>'",]+\.[^\s@<>'",]+/g, '(address)')
      .replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '(address)')
      .replace(/(?<![\w:])(?:[0-9a-f]{0,4}:){3,7}[0-9a-f]{0,4}(?![\w:])/gi, '(address)')
      .replace(/\b(pass(?:word|wd)?|pw|token|secret|key)(\s*[:=]\s*)\S+/gi, '$1$2(left out)')
      // A player's own files carry their name.
      .replace(/\b(plr(?:objs|alias)\/[^\s/]+\/)[^\s:,]+/g, '$1(player)')
      .replace(/(already equipped: )[A-Z][a-z]+,/, '$1(player),')
  )
}

/** The lines of a log that may be sent, saying how many are missing where. */
export function redactLog(lines: string[]): string[] {
  const result: string[] = []
  let leftOut = 0

  const closeGap = () => {
    if (leftOut) result.push(`(${leftOut} ${leftOut === 1 ? 'line' : 'lines'} left out)`)
    leftOut = 0
  }

  lines.forEach((line) => {
    const rule = WITHOUT_NAME.find(([pattern]) => pattern.test(line))
    const kept = rule
      ? line.replace(rule[0], rule[1])
      : ALLOWED.some((pattern) => pattern.test(line))
        ? line
        : null
    if (kept === null) {
      leftOut += 1
      return
    }
    closeGap()
    result.push(redact(kept))
  })
  closeGap()
  return result
}
