// The passive observation recorder: what it writes, what it may never do, and how a session is
// read back (#1212).
//
// The owner asked for it in their own words: "having it on observation mode where it's not for
// controlling but debugging, and I could send observation log when I do my testing to review with
// the service log". Two properties decide whether the file is worth sending, and each fails
// silently. A recorder that pressed anything would be a controller on a human's client, armed while
// they are testing. And a recorder armed by anything but a caller would carry a log of every session
// whether or not anyone asked, which is the opposite of what was asked for.
//
// The record is the status payload plus its own clock and one count, and not a second field list:
// two lists over one client state drift and nothing notices, which is why #1210 refactored its own
// two walks over one level. A reader who has read status has read this.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { blockAfter } from '../support/source-scan.js'
import { describeButtons, describeSample, dimensionName, readObservation, lastSamples, SAMPLE_LIMITS } from '../../src/driver/observation.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SERVER = 'tools/driver/src/main/java/eu/monoplayer/driver/DriverServer.java'
const README = 'tools/driver/README.md'
const HELPER = 'tools/driver/driver-client.mjs'
const CLI = 'tools/driver/observation.mjs'

const read = file => readFileSync(path.join(ROOT, file), 'utf8')
const source = () => read(SERVER)

function method (signature) {
  const text = source()
  const start = text.indexOf(signature)
  assert.ok(start > -1, SERVER + ' holds ' + signature)
  return text.slice(start, blockAfter(text, signature, signature + ' in ' + SERVER).close + 1)
}

// The watch arm of the dispatch, to the arm after it. Its own three actions are cases too, so a
// reader that stopped at the next case label would slice the arm off at its first action.
function watchArm () {
  const dispatch = method('private JsonObject dispatch(')
  const at = dispatch.indexOf('case "watch":')
  assert.ok(at > -1, 'dispatch holds case "watch":')
  const next = dispatch.indexOf('case "screenshot":', at)
  assert.ok(next > at, 'the watch arm ends where the next op begins')
  return dispatch.slice(at, next)
}

function caseBody (name) {
  const dispatch = method('private JsonObject dispatch(')
  const at = dispatch.indexOf('case "' + name + '":')
  assert.ok(at > -1, 'dispatch holds case "' + name + '":')
  const next = dispatch.indexOf('case "', at + name.length + 8)
  return dispatch.slice(at, next === -1 ? dispatch.length : next)
}

function writtenKeys (body) {
  return [...body.matchAll(/\b[a-zA-Z]+\.add(?:Property)?\("([a-zA-Z]+)"/g)].map(([, name]) => name)
}

// The fenced JSON examples of the page, parsed. Only the one that parses is a shape a reader can
// read, so a record the page got wrong fails here rather than in a session at a live client.
function blocks (filter) {
  const page = read(README)
  return [...page.matchAll(/```json\n([\s\S]*?)```/g)]
    .map(match => {
      try {
        return JSON.parse(match[1])
      } catch {
        return null
      }
    })
    .filter(entry => entry !== null && filter(entry))
}

const answerExample = () => {
  const found = blocks(entry => 'armed' in entry && 'intervalMs' in entry)
  assert.equal(found.length, 1, README + ' shows the watch answer once')
  return found[0]
}

const recordExample = () => {
  const found = blocks(entry => 't' in entry && 'hit' in entry && 'entitiesNear' in entry)
  assert.equal(found.length, 1, README + ' shows the observation record once')
  return found[0]
}

test('the recorder is armed by an op and by nothing else', () => {
  // The owner asked to arm it while they test. A recorder the constructor armed would write a file
  // for every session on every instance that loads this mod, and nobody asked for that.
  const dispatch = watchArm()
  assert.match(dispatch, /case "start" ->/, 'start is an action of the op')
  assert.match(dispatch, /case "stop" ->/, 'stop is an action of the op')
  assert.match(source(), /private JsonObject watchStart\(long ms\) \{/, 'one method arms it')
  const calls = [...source().matchAll(/watchStart\(/g)].length
  assert.equal(calls, 2, 'watchStart is declared once and called from the dispatch, and nowhere else')
  assert.doesNotMatch(method('public DriverServer(int port)'), /watch/i, 'loading the mod arms nothing')
  // An unknown action is refused rather than read as status: a caller who mistyped would otherwise
  // arm nothing and be told what it never asked for.
  assert.match(dispatch, /default -> error\("watch takes action start, stop or status/, 'a bad action is refused')
})

test('the recorder reads the game and presses nothing', () => {
  // This is the whole of what the owner asked for: "not for controlling but debugging". A recorder
  // that reached a key or an interaction call would be a controller, armed on a human's client while
  // they are playing, and the next report would be about the recorder.
  const bodies = [
    method('private JsonObject watchStart(long ms)'),
    method('private void watchTick()'),
    method('private JsonObject watchRecord(String t)'),
    method('private void watchAppend(JsonObject record)')
  ].join('\n')
  for (const press of ['setDown', 'keyAttack', 'keyUse', 'gameMode', 'startUseItem', 'startAttack',
    'setScreen', 'mouseClicked', 'setYRot', 'setXRot', 'getConnection\(\)\.send', 'Packet']) {
    assert.doesNotMatch(bodies, new RegExp(press), 'the recorder presses nothing: it must not reach ' + press)
  }
  const page = read(README)
  const row = page.split('\n').find(entry => entry.startsWith('| `watch start'))
  assert.ok(row, README + ' has a watch start row in its command table')
  assert.match(row, /presses nothing/, 'the row says so')
})

test('a sample is the status payload plus its own clock and one count', () => {
  // One field list, because two lists over one client state drift and nothing notices. The record
  // copies the payload the status op answers with, so a field added to status reaches the log too.
  const worker = method('private JsonObject watchRecord(String t)')
  assert.match(worker, /for \(Map\.Entry<String, JsonElement> field : status\(\)\.entrySet\(\)\)/,
    'the record copies the status payload rather than naming its fields again')
  assert.deepEqual(writtenKeys(worker).sort(), ['entitiesNear', 't'],
    'the record writes its clock and its count, and nothing else of its own')
  // The count is a count. The entities read sorts every row of the level, and one number per sample
  // does not need the order.
  const count = method('private int nearCount(double radius)')
  assert.doesNotMatch(count, /sort/, 'the count does not sort the level')
  assert.match(count, /distanceToSqr/, 'it counts the bodies within the radius it was given')
  assert.match(worker, /nearCount\(DEFAULT_ENTITY_RADIUS\)/,
    'and the sample counts at the radius the entities op reports by default')
})

test('the two fields the sample cannot measure are null rather than absent', () => {
  // A sample with no world is the evidence for one of the three causes, so it is written rather than
  // skipped. That means the count has no player to measure from, and a missing field would read as a
  // count of zero.
  const worker = method('private JsonObject watchRecord(String t)')
  assert.match(worker, /mc\.level == null \|\| mc\.player == null \? null : nearCount/,
    'no world is a null count')
  for (const body of [method('private void watchTick()'), worker]) {
    assert.doesNotMatch(body, /requireWorld\(\)/,
      'a sample is never skipped for a missing world: the screen and the level are what it reports')
  }
})

test('t is the wall clock in ISO-8601 UTC', () => {
  // The point of the file is to be read beside the proxy's own log, so its clock is the one every
  // other log line here writes rather than a counter or a millisecond offset from an arm.
  const worker = method('private JsonObject watchRecord(String t)')
  assert.match(worker, /addProperty\("t", t\)/, 't is the instant the sample was taken')
  assert.match(method('private void watchTick()'), /Instant\.now\(\)\.toString\(\)/,
    'and that instant is ISO-8601 UTC, the form every log line in this repository writes')
  assert.match(read(README), /ISO-8601 UTC/, README + ' says which clock t carries')
})

test('the file is the mod own, under the instance directory', () => {
  // Every op that writes a file writes under the game directory and answers with the absolute path.
  // A caller-named path would be the first op that lets a loopback client choose where this process
  // puts bytes.
  const declarations = [...source().matchAll(/private static final String OBSERVATION_FILE = "([^"]+)"/g)]
  assert.equal(declarations.length, 1, 'the file name has one home')
  assert.match(method('private JsonObject watchStart(long ms)'), /new File\(mc\.gameDirectory, OBSERVATION_FILE\)/,
    'the file sits under the instance own directory')
  assert.match(method('private JsonObject watchInfo()'), /getAbsolutePath\(\)/,
    'and the answer names it absolutely, the way screenshot answers')
  assert.match(read(README), new RegExp('minecraft/' + declarations[0][1]), README + ' names the file it writes')
})

test('the page prints the bounds the code declares, and no other number', () => {
  // A number in a document that no test reads is a number that is already wrong: the interval floor,
  // the default interval and the radius the count uses are declared once, in the mod, and the page
  // prints what those declarations say.
  const declared = name => {
    const found = source().match(new RegExp('private static final (?:long|double) ' + name + ' = ([0-9.]+)'))
    assert.ok(found, 'the mod declares ' + name)
    return String(Number(found[1]))
  }
  const page = read(README)
  const row = page.split('\n').find(entry => entry.startsWith('| `watch start'))
  assert.match(row, new RegExp('default ' + declared('DEFAULT_WATCH_INTERVAL_MS') + '\\b'),
    'the command table prints the default interval the code declares')
  assert.match(page, new RegExp('under ' + declared('MIN_WATCH_INTERVAL_MS') + ' ms is refused'),
    'the prose prints the floor the code declares')
  assert.match(page, new RegExp('same ' + declared('DEFAULT_ENTITY_RADIUS') + ' blocks'),
    'and the radius the count uses is the one entities reports by default')
})

test('the interval is refused rather than clamped, and reported back', () => {
  // The radius precedent: a value the mod silently rewrote would answer about a session nobody asked
  // for, and the caller would read a record per interval it never named.
  const interval = method('private static long watchInterval(JsonObject request)')
  assert.match(interval, /MIN_WATCH_INTERVAL_MS/, 'the floor is a named bound')
  assert.match(interval, /throw new IllegalArgumentException/, 'a value under it is refused')
  assert.doesNotMatch(interval, /Math\.max|Math\.min/, 'and never clamped')
  assert.match(method('private JsonObject watchInfo()'), /addProperty\("intervalMs", watchIntervalMs\)/,
    'the answer reports the interval the run used')
  const record = recordExample()
  assert.ok(!('intervalMs' in record), 'the interval belongs to the answer and not to each record')
})

test('one record is one line, and it is flushed', () => {
  // Nothing closes this file for the recorder: quit stops the client and exits, and tools/nath.sh
  // kill sends a signal. A buffered record is a sample the session loses.
  const append = method('private void watchAppend(JsonObject record)')
  const write = append.indexOf('watchWriter.write(')
  const newline = append.indexOf('watchWriter.newLine()')
  const flush = append.indexOf('watchWriter.flush()')
  assert.ok(write > -1 && newline > write && flush > newline, 'one record, a newline, then a flush')
  assert.match(append, /MAX_OBSERVATION_BYTES/, 'a runaway session is capped rather than filling the disk')
  assert.match(append, /watchStopped = "bytes"/, 'and the cap says why it stopped')
  assert.match(method('private JsonObject watchInfo()'), /addProperty\("stopped", watchStopped\)/,
    'the answer carries the reason')
  // A write that throws disarms the recorder instead of spinning on a file it cannot write.
  assert.match(append, /catch \(IOException e\) \{[\s\S]{0,200}watchStop\(\)/, 'a failed write disarms it')
})

test('quit disarms the recorder before it stops the client', () => {
  // The client exits 500 ms after it stops, so a session that ends with the client is closed here or
  // its last record is lost.
  const quit = caseBody('quit')
  const disarm = quit.indexOf('watchStop()')
  const stop = quit.indexOf('mc.stop()')
  assert.ok(disarm > -1, 'quit disarms the recorder')
  assert.ok(disarm < stop, 'and it does so before the client is stopped')
})

test('the page lists every field the answer writes, and the answer writes every field the page lists', () => {
  const info = method('private JsonObject watchInfo()')
  const example = answerExample()
  const listed = new Set(Object.keys(example))
  for (const key of writtenKeys(info)) {
    assert.ok(listed.has(key), 'the code writes ' + key + ' and the page does not list it')
  }
  for (const key of listed) {
    assert.ok(writtenKeys(info).includes(key), 'the page lists ' + key + ' and the answer does not write it')
  }
  // The three actions answer through one builder, so a caller reads the same fields whether it
  // armed, disarmed or asked.
  assert.equal((source().match(/return watchInfo\(\);/g) ?? []).length, 2,
    'start and stop both answer through watchInfo')
  // The clocks are instants a reader can join the journal with, and the last follows from the first,
  // the count and the interval. A second of 62 parses as NaN, which would make the one field this
  // ticket exists to make joinable the one field that is not.
  for (const key of ['startedAt', 'firstT', 'lastT']) {
    assert.ok(!Number.isNaN(Date.parse(example[key])), 'the example carries a real instant in ' + key)
  }
  assert.ok(example.stoppedAt === null || !Number.isNaN(Date.parse(example.stoppedAt)), 'stoppedAt is an instant or null')
  assert.equal(example.stopped, null, 'a session a caller stopped has no self-disarm reason')
  const span = Date.parse(example.lastT) - Date.parse(example.startedAt)
  const expected = (example.samples - 1) * example.intervalMs
  assert.ok(Math.abs(span - expected) <= example.intervalMs,
    'the last sample follows from the first, the count and the interval')
  // And the bytes are the records the page documents, so the two examples on one page cannot describe
  // two different records: the answer counts bytes and the record is what the bytes are made of.
  const recordBytes = Buffer.byteLength(JSON.stringify(recordExample()), 'utf8')
  assert.equal(example.bytes, example.samples * recordBytes,
    'bytes is the sample count times the record the page documents')
})

test('the page record is the payload the reader and the mod agree on', () => {
  // A field renamed in the mod and left behind on the page leaves the page describing a record no
  // session ever writes. Both directions, and the example is a fixture the reader accepts.
  const example = recordExample()
  const recordKeys = new Set([...writtenKeys(method('private JsonObject status(')), ...writtenKeys(method('private JsonObject watchRecord(String t)'))])
  const listed = new Set([...Object.keys(example), ...Object.keys(example.pos ?? {})])
  for (const key of recordKeys) {
    assert.ok(listed.has(key), 'the code writes ' + key + ' and the page record does not list it')
  }
  for (const key of listed) {
    assert.ok(recordKeys.has(key), 'the page record lists ' + key + ' and the code does not write it')
  }
  const reading = readObservation(JSON.stringify(example))
  assert.deepEqual(reading.skipped, 0, 'the page record is one line the reader parses')
  assert.equal(reading.records.length, 1)
  // Every field describeSample reads, held to the record the page documents: the entities-doc
  // precedent, because a field renamed in the mod and left behind in the reader prints a dash in
  // every line of a session with nothing red.
  for (const key of ['t', 'attackDown', 'useDown', 'screen', 'dimension', 'pos', 'yaw', 'pitch', 'health', 'food', 'held', 'hit', 'entitiesNear', 'fps']) {
    assert.ok(key in example, 'the reader reads ' + key + ' and the page record does not carry it')
  }
  for (const key of ['x', 'y', 'z']) {
    assert.ok(key in example.pos, 'the reader reads pos.' + key + ' and the page record does not carry it')
  }
  const line = describeSample(reading.records[0])
  assert.ok(!line.includes('\n'), 'one sample is one line')
  assert.match(line, /hit entity 27 minecraft:villager 2\.34 blocks in reach/, 'the line names what the crosshair was on')
  assert.match(line, /minecraft:overworld/, 'and prints the dimension a person reads')
  // Character for character, and not by fragments: this is what pins every name describeSample reads to
  // the record the mod writes, so a field renamed on both sides without the reader is caught here rather
  // than by a person reading a session with a dash where the held item was.
  const pageLine = read(README).split('\n').find(entry => entry.startsWith(example.t))
  assert.ok(pageLine, README + ' shows the line the reader prints for the record it documents')
  assert.equal(pageLine, line, 'the page line is the reader\'s line, character for character')
})

test('every record says which mouse buttons are held', () => {
  // #1215: the recorder samples one moment per interval, so the click it cannot see is the one that
  // fell between two records. A record that says "use held, hit an entity, no screen" beside a front
  // journal with no use_entity is the owner's finding in one file. Two booleans and no second mixin:
  // the mod already sets and reads mc.options.keyUp in move.
  const status = method('private JsonObject status(')
  const writes = [...status.matchAll(/out\.addProperty\("([a-zA-Z]+)"/g)].map(([, key]) => key)
  // First in the payload and not inside a branch. A record is written from a pause screen and from a
  // client that never joined a world, so a field a conditional can drop is a field absent from the
  // one kind of sample that explains the most.
  assert.deepEqual(writes.slice(0, 2), ['attackDown', 'useDown'],
    'the buttons are the first two fields, so no branch can drop them from a record')
  assert.match(status, /addProperty\("attackDown", mc\.options\.keyAttack\.isDown\(\)\)/,
    'the attack button is the client own binding, read')
  assert.match(status, /addProperty\("useDown", mc\.options\.keyUse\.isDown\(\)\)/,
    'and the use button the same way')
  assert.doesNotMatch(status, /\.setDown\(/, 'the payload reads both keys and presses neither')
  for (const write of status.split('\n').filter(entry => /addProperty\("(?:attackDown|useDown)"/.test(entry))) {
    assert.match(write, /isDown\(\)/, 'each field is a read of the key it names, and never a press')
  }
  // The limit sits where the field lives, in the words the issue uses: this narrows the gap and does
  // not close it, and the design that closes it is a second mixin rather than a field.
  const above = status.slice(0, status.indexOf('"attackDown"'))
  assert.match(above, /shorter than the interval/,
    'the comment on the field says a tap shorter than the interval still falls between two records')
  assert.match(above, /mixin/i,
    'and that an event-driven recorder is a second mixin, which is its own decision')
  // The column, and the three states a session can be in. A record older than this field prints a
  // dash, the same way any field the record does not carry does, so an old session is still a session.
  assert.equal(describeButtons({ attackDown: true, useDown: false }), 'buttons attack')
  assert.equal(describeButtons({ attackDown: false, useDown: true }), 'buttons use')
  assert.equal(describeButtons({ attackDown: true, useDown: true }), 'buttons attack+use')
  assert.equal(describeButtons({ attackDown: false, useDown: false }), 'buttons none')
  assert.equal(describeButtons({}), 'buttons -')
  // The word is not held: describeSample already prints `held` for the held item, and one word for
  // two things on one line is a line a person reads wrong.
  assert.match(read('src/driver/observation.js'), /'held ' \+ field\(record\.held\)/,
    'held stays the held item')
  const line = describeSample(recordExample())
  assert.match(line, / buttons \S+ /, 'the line carries the buttons between the item and the crosshair')
  assert.ok(line.indexOf('buttons') > line.indexOf('held '), 'after the held item')
  assert.ok(line.indexOf('buttons') < line.indexOf('hit '), 'and before what the crosshair is on')
  // The limit --limits prints, beside the interval sentence it already printed: two presses in one
  // interval, a screen that releases every key, and the mod's own break and place, which hold these
  // same keys down.
  const limits = SAMPLE_LIMITS.join(' ')
  assert.match(limits, /state and not a press/, 'the reader says a held button is state, not a press')
  assert.match(limits, /two presses inside one interval/, 'and that two presses in one interval collapse')
  assert.match(limits, /screen up/, 'and that a screen releases every key')
  assert.match(read(CLI), /SAMPLE_LIMITS/, 'and the command prints them')
})

test('the helper forwards an action it checked', () => {
  // Number('one') is NaN, which JSON writes as null, and the mod reads a null ms as its default
  // interval, so a typo would arm a session at an interval the caller never named.
  const helper = read(HELPER)
  assert.match(helper, /op === 'watch'/, 'the helper knows the op')
  assert.match(helper, /\['start', 'stop', 'status'\]\.includes\(request\.action\)/, 'an unknown action is refused here')
  assert.match(helper, /request\.ms = Number\(args\[1\]\)/, 'the interval is forwarded only when it was given')
  assert.match(helper, /Number\.isFinite\(Number\(args\[1\]\)\)/, 'and only after being checked')
  assert.match(helper, /process\.exit\(2\)/, 'a bad action is refused with the usage, not sent')
})

test('the reader prints one line per sample and says what it could not parse', () => {
  // A client killed mid-write leaves a truncated last line, and refusing the file would throw away
  // the session a person is reading for.
  const text = [
    '{"t":"2026-12-14T15:31:01.000Z","screen":"none","hit":{"kind":"miss","point":{"x":0,"y":0,"z":0}},"fps":121,"entitiesNear":0}',
    '{"t":"2026-12-14T15:31:02.000Z","screen":"none","hit":{"kind":"block","point":{"x":0,"y":0,"z":0},"block":{"pos":{"x":0,"y":-60,"z":4},"face":"up"}},"entitiesNear":3}',
    '{"t":"2026-12-14T15:31:03.000Z","screen":"none","hit":{"ki'
  ].join('\n')
  const reading = readObservation(text)
  assert.equal(reading.records.length, 2, 'two whole records are read')
  assert.equal(reading.skipped, 1, 'the truncated line is counted and not thrown as an error')
  const lines = reading.records.map(describeSample)
  assert.deepEqual(lines.length, 2, 'one line per sample')
  assert.match(lines[0], /hit miss/, 'a miss says so')
  assert.match(lines[1], /hit block 0,-60,4 face up/, 'a block names its position and its face')
  // The last n, for a session too long to read whole.
  assert.equal(lastSamples(reading, 1).records.length, 1, '--limit reads the tail')
  assert.deepEqual(lastSamples(reading, 0).records.length, 2, 'and no limit reads all of it')
  // A field the record does not carry is a dash, not a thrown read: an older session is still a
  // session, and the reader is what says which fields it had.
  assert.doesNotMatch(describeSample({}), /undefined|null/, 'a record with nothing in it reads as dashes')
  assert.equal(dimensionName('ResourceKey[minecraft:dimension / minecraft:overworld]'), 'minecraft:overworld')
  assert.equal(dimensionName('minecraft:the_nether'), 'minecraft:the_nether')
  assert.ok(SAMPLE_LIMITS.length > 0, 'the reader names what a record cannot say')
  assert.match(read(CLI), /SAMPLE_LIMITS/, 'and the command prints them')
})
