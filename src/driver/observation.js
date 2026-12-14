// The observation log a real client writes about itself (#1212): one JSON record per
// sample, read here as one line per sample.
//
// #1212 is the owner's "my clicks on a Spigot NPC and on a plugin crate produce left-click
// frames and no right-click frame at all". The mod grew two halves for it: status answers with
// what the crosshair is on, and the watch op writes that payload once per interval to a file
// under the instance's own directory. This module reads that file. It is the reader half, so the
// record's shape has one parser and one home: the mod writes it, this reads it, and the page
// documents it.
//
// The record's fields are the mod's status payload plus its own clock and one count, and this
// module accepts what it is given rather than declaring the list a second time: a field renamed
// in DriverServer.java leaves this reader answering nothing for it, and test/driver/watch.test.js
// is what fails. What a sample cannot say is SAMPLE_LIMITS below, in the words a report can quote.
//
// Not a tool: tools/driver/observation.mjs is the command line over this.
const isObject = value => value !== null && typeof value === 'object'

// What one observation record cannot say, and the boundary a report has to quote beside it. Named
// together because a report that quotes one without the others is claiming more than the file
// holds.
export const SAMPLE_LIMITS = Object.freeze([
  'A sample is one moment per interval, not a click. A press shorter than the interval can fall between two records, so an absent press here is not an absent press.',
  // #1215's field, and its boundary in the same list as the interval sentence above it: the buttons
  // narrow the gap that sentence names, and they do not end it.
  'A held button is state and not a press: two presses inside one interval read as one held button or as none. A client with a screen up releases every key when the screen opens, so both flags read false while a hand is on the mouse. The break and place ops set those same keys down themselves, so a press a run scripted reads like a press a person made. A tap shorter than the interval is still missed, so these two flags narrow the gap and do not end it.',
  'A record is one client\'s belief about its own crosshair, and never the server\'s view. Whether the frame a press wrote reached the backend is the front\'s journal, and the two are read side by side.',
  't is the client machine\'s wall clock in ISO-8601 UTC. The proxy\'s packet journal carries epoch milliseconds, so joining the two files converts one side, and a clock that steps backwards reorders the records around the step.',
  'The recorder is armed by a caller and off by default, so a session with no records is a session nobody armed rather than a client that did nothing.'
])

// The lines of one observation file, in the order the mod wrote them. A line that will not parse
// is counted and skipped, because a client killed mid-write leaves one: refusing the whole file
// would throw away the session a person is reading for.
export function readObservation (text) {
  const records = []
  let skipped = 0
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    try {
      const record = JSON.parse(trimmed)
      if (!isObject(record) || Array.isArray(record)) throw new Error('not a record')
      records.push(record)
    } catch {
      skipped += 1
    }
  }
  return { records, skipped }
}

// The last n records of a file, for a session too long to read whole.
export function lastSamples (reading, limit) {
  const count = Number(limit)
  if (!Number.isFinite(count) || count <= 0 || reading.records.length <= count) return reading
  return { records: reading.records.slice(-count), skipped: reading.skipped }
}

const number = (value, digits) => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed.toFixed(digits) : '-'
}

const field = (value) => (value === null || value === undefined ? '-' : String(value))

// The dimension under the name a person reads. status reports the ResourceKey's debug rendering
// ("ResourceKey[minecraft:dimension / minecraft:overworld]"), which is that payload's to change and
// not this reader's, so this prints the registry name out of it.
export function dimensionName (dimension) {
  if (typeof dimension !== 'string' || dimension === '') return '-'
  const matched = dimension.match(/minecraft:([a-z0-9_]+)\]$/)
  return matched === null ? dimension : 'minecraft:' + matched[1]
}

// Which mouse buttons the client held when it took the sample (#1215), under the two names the
// record writes. This is the column a session is read for a click the recorder cannot see on its
// own, and SAMPLE_LIMITS says in the words a report quotes what it still misses. A record older
// than the field prints the dash every absent field prints, so `-` and `none` are two answers: an
// old session, and a moment nothing was held.
export function describeButtons (record) {
  if (typeof record.attackDown !== 'boolean' || typeof record.useDown !== 'boolean') return 'buttons -'
  const down = []
  if (record.attackDown === true) down.push('attack')
  if (record.useDown === true) down.push('use')
  return 'buttons ' + (down.length === 0 ? 'none' : down.join('+'))
}

// What the crosshair was on, in the words a session is scanned with. The three arms are the three
// causes #1212 exists to tell apart, so each names its own evidence.
export function describeHit (hit) {
  if (!isObject(hit) || hit.kind === undefined) return 'hit -'
  if (hit.kind === 'entity' && isObject(hit.entity)) {
    const reach = hit.entity.inReach === true
      ? 'in reach'
      : hit.entity.inReach === false ? 'out of reach' : 'reach -'
    return 'hit entity ' + field(hit.entity.id) + ' ' + field(hit.entity.type) +
      ' ' + number(hit.entity.distance, 2) + ' blocks ' + reach
  }
  if (hit.kind === 'block' && isObject(hit.block)) {
    const pos = isObject(hit.block.pos) ? hit.block.pos : {}
    return 'hit block ' + field(pos.x) + ',' + field(pos.y) + ',' + field(pos.z) +
      ' face ' + field(hit.block.face)
  }
  return 'hit ' + field(hit.kind)
}

// One sample, one line: the columns a person reads a session by, widest first. The same line for
// every record however the game was, so a session scans as a column.
export function describeSample (record) {
  const pos = isObject(record.pos) ? record.pos : {}
  const screen = typeof record.screen === 'string' ? record.screen.split('.').pop() : '-'
  return [
    field(record.t),
    screen,
    dimensionName(record.dimension),
    '(' + number(pos.x, 2) + ', ' + number(pos.y, 2) + ', ' + number(pos.z, 2) + ')',
    'yaw ' + number(record.yaw, 1),
    'pitch ' + number(record.pitch, 1),
    'hp ' + field(record.health),
    'food ' + field(record.food),
    'held ' + field(record.held),
    describeButtons(record),
    describeHit(record.hit),
    'near ' + field(record.entitiesNear),
    'fps ' + field(record.fps)
  ].join('  ')
}
