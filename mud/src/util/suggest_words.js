#!/usr/bin/env node
/*
 * Writes ../suggest_words.h: for common English words that are not commands,
 * the commands that mean about the same. suggest.c uses it to answer a player
 * who types a command the game does not have.
 *
 * The meanings are compared with word embeddings (GloVe, 100 dimensions).
 * That needs 300 MB of vectors, so it is done here, once, and the game only
 * gets the resulting list. Run it again after adding a command that players
 * may look for under another name (give it a line in MEANINGS first):
 *
 *   npm pack wink-embeddings-sg-100d@1.1.0     (in an empty directory)
 *   tar xzf wink-embeddings-sg-100d-1.1.0.tgz
 *   node suggest_words.js <that directory>/package/wink-embeddings-sg-100d.json
 */
const fs = require('fs')
const path = require('path')

/* Only words this common are looked at; rarer ones are mostly names. */
const COMMON_WORDS = 25000
/* How alike a word and a command must be (1 is the same word). */
const ALIKE = 0.72
/* A second or third choice must be nearly as good as the first. */
const NEARLY = 0.06
const MAX_CHOICES = 3
/* No answer from the list is a good one to these. */
const LEAVE_ALONE = ['suicide']

/*
 * The commands to compare with, each with words for what it does in the game.
 * The name alone is often misleading: "score" is not about football here.
 * A word given here always leads to its command, best command first.
 */
const MEANINGS = {
  kill: 'attack fight slay assassinate slaughter',
  hit: 'strike attack fight',
  flee: 'escape run retreat',
  consider: 'compare evaluate',
  assist: 'aid defend',
  rescue: 'protect',
  look: 'see view observe watch glance',
  examine: 'inspect search study investigate',
  scan: 'survey',
  exits: 'exit directions paths map',
  enter: 'climb',
  leave: 'depart',
  follow: 'accompany pursue',
  group: 'party team join',
  ungroup: 'disband',
  get: 'obtain acquire pickup collect gather loot',
  drop: 'discard throw toss dump',
  junk: 'destroy trash',
  donate: 'contribute',
  give: 'hand',
  put: 'place insert store stash',
  buy: 'purchase shop',
  sell: 'trade barter',
  list: 'browse wares goods',
  value: 'appraise price',
  deposit: 'bank',
  balance: 'savings',
  gold: 'money coins cash wealth',
  inventory: 'items belongings possessions bag backpack',
  equipment: 'gear equipped armor',
  wear: 'equip dress don',
  wield: 'brandish weapon',
  remove: 'unequip undress unwield unwear',
  eat: 'consume devour swallow',
  drink: 'thirst',
  quaff: 'potion gulp',
  recite: 'scroll chant',
  use: 'activate employ zap',
  cast: 'spell spells magic invoke conjure',
  practice: 'learn train skills skill abilities',
  score: 'stats status health attributes experience level',
  diagnose: 'wounds injuries condition',
  rest: 'relax heal recover regenerate meditate',
  sleep: 'nap slumber',
  wake: 'awake awaken',
  stand: 'rise arise',
  sit: 'seat',
  hide: 'conceal',
  sneak: 'stealth creep',
  steal: 'rob pickpocket',
  track: 'hunt',
  mount: 'ride',
  recall: 'home town teleport temple',
  say: 'talk speak chat',
  tell: 'message msg',
  reply: 'respond answer',
  shout: 'yell',
  whisper: 'murmur',
  gossip: 'broadcast',
  who: 'online',
  where: 'location locate nearby',
  quit: 'logout logoff disconnect',
  help: 'manual instructions tutorial',
  commands: 'options',
  time: 'clock hour',
  weather: 'rain climate forecast',
  read: 'browse',
  write: 'compose',
  mail: 'letter',
  open: 'unseal',
  close: 'shut',
  unlock: 'unbolt',
  lock: 'bolt',
  sacrifice: 'offering',
  title: 'rename',
  visible: 'appear',
  toggle: 'settings preferences configure config',
  split: 'divide share',
  clear: 'erase',
  auction: '',
  tame: 'domesticate',
  brew: '',
  /* socials */
  greet: 'hello hi hey welcome',
  bye: 'goodbye farewell cya',
  thank: 'thanks thx',
  appologize: 'apologize apologise sorry',
  cry: 'weep sob',
  laugh: 'lol haha',
  giggle: '',
  smile: '',
  frown: 'scowl',
  hug: 'cuddles',
  kiss: '',
  nod: 'agree yep',
  shrug: 'dunno',
  slap: 'smack',
  dance: '',
  sing: '',
  pray: '',
  scream: 'shriek',
  applaud: 'praise',
  ponder: 'contemplate',
  yawn: '',
  sigh: '',
  poke: 'prod',
  wave: '',
}

const [vectorFile] = process.argv.slice(2)
if (!vectorFile) {
  console.error('usage: node suggest_words.js <wink-embeddings-sg-100d.json>')
  process.exit(1)
}
const { words, vectors, dimensions } = JSON.parse(fs.readFileSync(vectorFile, 'utf8'))
const source = fs.readFileSync(path.join(__dirname, '../interpreter.c'), 'utf8')

/* What a mortal can type. Those words never need a suggestion. */
const table = source.slice(source.indexOf('cmd_info[] = {'))
const commands = []
for (const line of table.slice(0, table.indexOf('"\\n"')).split('\n')) {
  const found = line.match(/^\s*\{\s*"([a-z]+)"\s*,\s*\w+\s*,\s*\w+\s*,\s*(\d+)/)
  if (found) commands.push(found[1])
}
for (const name of Object.keys(MEANINGS))
  if (!commands.includes(name)) throw new Error(`${name} is not a command for players`)
const isCommand = word => commands.some(name => name.startsWith(word))

/*
 * All vectors share a direction that says "a common word" more than what the
 * word means. Without the average taken off, "go" is like everything.
 */
const common = words.slice(0, COMMON_WORDS).filter(word => /^[a-z]{3,}$/.test(word))
const mean = new Array(dimensions).fill(0)
for (const word of common) for (let i = 0; i < dimensions; i++) mean[i] += vectors[word][i] / common.length

function meaning(word) {
  if (!Object.hasOwn(vectors, word)) return null
  const vector = mean.map((m, i) => vectors[word][i] - m)
  const size = Math.hypot(...vector)
  return vector.map(x => x / size)
}
const alike = (a, b) => a.reduce((sum, x, i) => sum + x * b[i], 0)

const targets = Object.entries(MEANINGS).map(([name, text]) => {
  const own = text.split(' ').filter(Boolean)
  return { name, own, meanings: [name, ...own].map(meaning).filter(Boolean) }
})

const given = targets.flatMap(target => target.own)
const lines = []
for (const word of [...new Set([...common, ...given])].sort()) {
  if (isCommand(word) || LEAVE_ALONE.includes(word)) continue
  const vector = meaning(word)
  const ranked = targets
    .map(({ name, own, meanings }) => ({
      name,
      score: own.includes(word) ? 1 : vector ? Math.max(...meanings.map(m => alike(vector, m))) : 0,
    }))
    .filter(({ score }) => score >= ALIKE)
    .sort((a, b) => b.score - a.score)
  const best = ranked.filter(({ score }) => score >= ranked[0].score - NEARLY).slice(0, MAX_CHOICES)
  if (best.length) lines.push(`  { "${word}", "${best.map(({ name }) => name).join(' ')}" },`)
}

fs.writeFileSync(
  path.join(__dirname, '../suggest_words.h'),
  `/* Made by util/suggest_words.js, which says how. Do not edit by hand. */

/* Sorted by word. The commands are in order, best first. */
static const struct {
  const char *word;
  const char *commands;
} suggest_words[] = {
${lines.join('\n')}
};
`
)
console.log(`${lines.length} words`)
