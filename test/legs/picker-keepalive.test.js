// #1205: a client held in the picker is disconnected after 30 seconds, every time.
//
// Measured on the dev lane with a real 26.2 client: three picker sessions ended at
// 30.7 s, 30.2 s and 30.2 s with `socketClosed`, and the client's own screen read
// "Connection Lost / Timed out". Thirty seconds is the client's read timeout, and
// nothing answered it: `keep_alive` is the backend's frame, owned per leg
// (`PLAY_PER_LEG`, src/core/clientbound-policy.js), and the library's server-side
// keep-alive plugin starts on the `'play'` state alone
// (`src/server/keepalive.js`, resolved with
// `node -p "require.resolve('minecraft-protocol')"`). A picker client is held in the
// configuration phase for as long as it reads the list, so it never reaches play and
// no one writes it a frame.
//
// Seam: a real protocol client at a listening offline front leg, as
// test/legs/picker-ends.test.js and test/legs/picker-click-routing.test.js drive it.
// Nothing stands in for the leg: every assertion reads a frame the client decoded, the
// record the leg journaled for it, or a number the leg counted.
//
// The client's read timeout is run by the rig, and that is deliberate.
// minecraft-protocol's own copy arms only once a `keep_alive` arrives
// (`src/client/keepalive.js`), so a client that receives none never arms it, and a
// case that only waited would stay green on the tree this ticket is about. The rule the
// rig runs is the vanilla client's, which starts at the connection: 30 s with nothing
// arriving ends the session. The lifetime case below fails on the unfixed tree at that
// first timeout, which is the report.
//
// Cost: the lifetime case is one real 45 s wait. 90 s, three client read timeouts, was
// the first shape of it, and it doubled the gate for a boundary the case crosses once: a
// picker client still connected one timeout plus a margin did not disconnect at the
// timeout, and a regression that brings the silence back reds here at the same 30 s.
// Every other case here runs on a cadence shortened through the leg's own option and
// takes milliseconds.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import mc from 'minecraft-protocol'

import { PICKER_KEEPALIVE_INTERVAL_MS, createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { readConfigurationBaseline } from '../../src/legs/configuration-baseline.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'
import { buildCustomClickAction } from '../../src/core/dialog-codec.js'
import { verbIdFor } from '../../src/core/picker.js'
import { settleUntil } from '../support/settle.js'

const VERSION = '26.2'
const NAME = 'Probe'
const SERVER = 'sky:25565'
const BASELINE = readConfigurationBaseline()

// The client's read timeout, and the rule a real one ends a session by: 30 s with no
// frame arriving. Its own sentence is "Timed out", and a picker that writes nothing
// meets it every time.
//
// Read out of the installed library's own plugin rather than copied from the ticket, as
// test/legs/library-login-refusals.test.js reads its refusal sentences: a fork bump that
// moves this number fails the cadence case below, and a number restated here would not.
const KEEPALIVE_PLUGIN = fs.readFileSync(
  createRequire(import.meta.url).resolve('minecraft-protocol/src/client/keepalive.js'),
  'utf8'
)
const CLIENT_READ_TIMEOUT_MS = Number(/\|\|\s*(\d+)\s*\*\s*1000/.exec(KEEPALIVE_PLUGIN)?.[1]) * 1000
// A pattern that stopped matching would make every wait in this file infinite rather
// than wrong, so the read is checked where it is made.
if (!Number.isFinite(CLIENT_READ_TIMEOUT_MS) || CLIENT_READ_TIMEOUT_MS <= 0) {
  throw new Error('the installed client keepalive plugin no longer states its read timeout as "<n> * 1000"')
}
// The lifetime this case asserts: the client's timeout, plus a margin, so the watch
// crosses the boundary the bug sits on and leaves room for a machine that ticks late. At
// three quarters of a client timeout the margin is more than one cadence, so one late
// keep-alive is not what ends this case. It is not a second timeout: 90 s was the first
// shape, and #1205's "three timeouts" bought 45 s of gate for nothing past the boundary.
const SURVIVAL_MS = CLIENT_READ_TIMEOUT_MS + 15_000

// A cadence short enough that a case reads several keep-alives without waiting, through
// the leg's own option. The deployed number is the default, and the lifetime case below
// runs at it.
const FAST_MS = 25

function records (lines, event) {
  return lines.filter(line => line.event === event).map(line => line.fields)
}

// Every interval handle the leg armed, and the ones it cleared. Read at the two
// functions that arm and clear timers, so a handle no end cleared is the object the
// process holds rather than a copy of the leg's state: a leaked interval is exactly
// what no record can show. test/legs/picker-ends.test.js reads a timeout the same way.
async function watchIntervals (run) {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const armed = []
  const cleared = new Set()
  globalThis.setInterval = (fn, ms, ...rest) => {
    const handle = realSetInterval(fn, ms, ...rest)
    if (String(new Error().stack).includes('live-front.js')) armed.push(handle)
    return handle
  }
  globalThis.clearInterval = (handle, ...rest) => {
    if (armed.includes(handle)) cleared.add(handle)
    return realClearInterval(handle, ...rest)
  }
  try {
    await run({ armed, cleared })
    return { armed, cleared }
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
}

// One picker lane, one real client, and what the client read.
//
// `keepAliveMs` is the leg's cadence, and the default is the deployed one so the
// lifetime case runs on the number a lane runs. The client's read timeout is this rig's,
// run from the connection for the reason the file's header gives.
async function withPickerLane (run, { keepAliveMs = PICKER_KEEPALIVE_INTERVAL_MS, rows = [{ name: SERVER }] } = {}) {
  // The reader answers null for a missing file, and the leg then denies every join
  // `picker_unavailable`: the case would name the dialog rather than the keep-alive.
  assert.notEqual(BASELINE, null, 'src/legs/configuration-baseline/26.2.json is committed')
  const lines = []
  const journaled = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    configurationBaseline: BASELINE,
    pickerServers: () => ({ source: rows.length === 0 ? 'none' : 'allowed', reason: null, rows }),
    getSnapshotConfig: () => BASELINE.replayFrames,
    pickerKeepAliveMs: keepAliveMs,
    // The check is a lane's input and this file claims the write, not the check: a lane
    // that could not parse its own keep-alive is not the state under test here.
    wireMode: 'off',
    journal: { frame: record => journaled.push(record) },
    log: (event, fields) => lines.push({ event, fields })
  })
  let bot = null
  let silentFor = null
  try {
    const { port } = await leg.listen()
    leg.setLoginStartHandler(() => ({ allowed: true, picker: true }))
    bot = mc.createClient({
      host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: true
    })
    const seen = [] // every frame the client decoded, in order
    const keepAlives = [] // the keep-alives among them, with the state they arrived in
    const states = []
    const disconnects = []
    const clientErrors = []
    bot.on('packet', (data, meta) => seen.push({ name: meta?.name ?? null, at: Date.now() }))
    bot.on('keep_alive', packet => keepAlives.push({ state: bot.state, id: packet.keepAliveId }))
    bot.on('state', next => states.push(next))
    bot.on('disconnect', packet => disconnects.push(packet))
    bot.on('error', error => clientErrors.push(String(error?.message ?? error)))
    // The client's read timeout, from the connection and not from the first frame it
    // reads: a silent lane ends the session here, which is the report's 30 s.
    let readTimeout = null
    let last = Date.now()
    const arm = () => {
      clearTimeout(silentFor)
      last = Date.now()
      silentFor = setTimeout(() => {
        readTimeout = Date.now() - last
        try { bot.end('timed out') } catch { /* already gone */ }
      }, CLIENT_READ_TIMEOUT_MS)
      silentFor.unref?.()
    }
    arm()
    bot.on('packet', arm)
    return await run({
      leg,
      bot,
      // The bytes of one answer to the picker's dialog, written as a real client writes
      // them: the id is the one the click names, at the level it names.
      click: id => bot.writeRaw(buildCustomClickAction({ state: 'configuration', id })),
      lines,
      journaled,
      seen,
      keepAlives,
      states,
      disconnects,
      clientErrors,
      readTimeoutOf: () => readTimeout
    })
  } finally {
    clearTimeout(silentFor)
    try { bot?.socket?.destroy() } catch { /* the client was already gone */ }
    await leg.close()
  }
}

// The gaps between the frames the client read, in milliseconds, and how long it has
// been silent since the last one. The read-timeout case reads the largest of them.
function gaps (seen) {
  const found = []
  for (let at = 1; at < seen.length; at++) found.push(seen[at].at - seen[at - 1].at)
  if (seen.length > 0) found.push(Date.now() - seen[seen.length - 1].at)
  return found
}

test('#1205 a picker client is written a configuration keep-alive, and the journal has it', async () => {
  await withPickerLane(async ({ leg, journaled, keepAlives, states, clientErrors, lines }) => {
    await settleUntil(() => keepAlives.length >= 3, 'the keep-alive the picker never wrote')

    // The state is the one the client is in and can parse: the picker holds it in the
    // configuration phase, and a keep-alive written in the play table would be another
    // packet's id with its bytes left over.
    assert.deepEqual(states, ['login', 'configuration'],
      'the client entered the configuration phase and never left it')
    assert.deepEqual(keepAlives.slice(0, 3).map(read => read.state), ['configuration', 'configuration', 'configuration'],
      'every keep-alive reached the client in the configuration state it parses')
    // The id the client read is the id the leg wrote. The field is an `i64`, and the
    // library's writer takes a JS number for one by writing eight zero bytes (#973), so a
    // number here would arrive as the same zero on every frame and this is what catches it.
    // The decoded value is the library's 64-bit wrapper, which prints as its two halves.
    assert.deepEqual(keepAlives.slice(0, 3).map(read => JSON.stringify(read.id)), ['[0,1]', '[0,2]', '[0,3]'],
      'each keep-alive carried the id the leg gave it, not one value for every frame')

    // The record of the write, as docs/telemetry.md shapes it: the frame this leg
    // authored, for a connection that holds no channel. A picker client has no body, so
    // the channel is null and the path says the frame was the proxy's own.
    const written = journaled.filter(record => record.name === 'keep_alive')
    assert.ok(written.length >= 3, 'the leg journaled each keep-alive it wrote')
    for (const record of written) {
      assert.equal(record.dir, 'f2c')
      assert.equal(record.state, 'configuration')
      assert.equal(record.channel, null, 'a picker client holds no channel and the record says so')
      assert.equal(record.path, 'synth', 'the leg authored the frame rather than relaying one')
    }

    // The count off the same run, so a count and a record cannot disagree.
    assert.equal(leg.metrics.pickerKeepAlives, written.length,
      'the number the heartbeat publishes is the number of frames the journal holds')
    assert.deepEqual(clientErrors, [])
    assert.deepEqual(records(lines, 'frontClientEnd'), [], 'the client is still connected')
  }, { keepAliveMs: FAST_MS })
})

test('#1205 the keep-alive is written while the client waits, and only while it waits', async () => {
  const watch = await watchIntervals(() => withPickerLane(async ({ leg, keepAlives }) => {
    await settleUntil(() => keepAlives.length >= 2, 'the keep-alive the picker never wrote')
    assert.ok(leg.metrics.pickerKeepAlives >= 2)
  }, { keepAliveMs: FAST_MS }))

  assert.equal(watch.armed.length, 1, 'one interval per picker connection')
  assert.deepEqual(watch.armed.filter(handle => !watch.cleared.has(handle)), [],
    'and the connection ending clears it, so no picker interval outlives the client it was writing to')
})

// #1205's own fence, kept as a case: a refusal is not this bug. A client the lane turns
// away is told why and ended at once, and the keep-alive must not hold that connection
// open for a cadence it has nothing to say in.
test('#1205 a picker the lane refuses is still ended at once, not kept alive', async () => {
  await withPickerLane(async ({ leg, disconnects, lines }) => {
    await settleUntil(() => disconnects.length === 1, 'the sentence a lane that offers nothing gives')
    await settleUntil(() => lines.some(line => line.event === 'frontClientEnd'), 'the refused client to end')
    assert.equal(records(lines, 'configurationEnded')[0].reason, 'picker_empty')
    assert.equal(leg.metrics.pickerRefusals, 1)
  }, { rows: [], keepAliveMs: FAST_MS })
})

// The same fence at the level a verb answers from: the Spectate below is refused by the
// landing (no core is wired to watch a body) and ends the client, which is #1205's
// "a refusal that closes a session is not this bug". The keep-alive must not hold that
// connection for a cadence it has nothing to say in.
test('#1205 a verb a picker refuses still ends the client, and no keep-alive follows it', async () => {
  await withPickerLane(async ({ leg, click, disconnects, lines, seen }) => {
    // The click is a real client's answer, so it goes after the dialog the client answers:
    // a frame written while the leg still reads the login table is not a click.
    await settleUntil(() => seen.some(frame => frame.name === 'show_dialog'), 'the picker dialog at the client')
    click(verbIdFor('spectate', SERVER))
    await settleUntil(() => disconnects.length === 1, 'the sentence a refused Spectate gives')
    await settleUntil(() => lines.some(line => line.event === 'frontClientEnd'), 'the refused client to end')

    assert.equal(records(lines, 'configurationEnded')[0].reason, 'spectate_refused')
    // The two vocabularies docs/telemetry.md keeps apart: the end reason is
    // `spectate_refused`, and the map is keyed by the answer's own word.
    assert.deepEqual(leg.metrics.pickerRefusalsByReason, { no_spectator_sink: 1 })
    // What the client was handed after the sentence: nothing. Three cadences is long
    // enough for an armed interval to show itself, and the frame count is read off a
    // window rather than one instant so a write already in flight is not missed.
    const wrote = new Set(seen.map(frame => frame.name)).size
    const settled = leg.metrics.pickerKeepAlives
    await new Promise(resolve => setTimeout(resolve, FAST_MS * 3))
    assert.equal(leg.metrics.pickerKeepAlives, settled, 'the loop is gone with the connection it wrote to')
    assert.equal(new Set(seen.map(frame => frame.name)).size, wrote, 'and the client read nothing more')
  }, { keepAliveMs: FAST_MS })
})

test('#1205 a picker client survives its read timeout with a margin', async () => {
  await withPickerLane(async ({ bot, keepAlives, states, seen, lines, clientErrors, readTimeoutOf }) => {
    const started = Date.now()
    await settleUntil(() => Date.now() - started >= SURVIVAL_MS,
      'the picker client to sit its read timeout and a margin', SURVIVAL_MS + 60_000)

    assert.equal(readTimeoutOf(), null,
      'the client was never silent for its read timeout, which is the 30 s a picker client died at')
    assert.notEqual(bot.ended, true, 'the client is still connected after ' + SURVIVAL_MS + ' ms')
    assert.deepEqual(states, ['login', 'configuration'],
      'and it is still in the picker, in the phase the picker opened')
    assert.deepEqual(records(lines, 'frontClientEnd'), [], 'the lane ended no client')

    // The cadence a client depends on is a number the leg declares: no silence longer
    // than one client read timeout, and three keep-alives inside the window, which is one
    // more than a cadence may lose.
    assert.ok(keepAlives.length >= 3,
      'the client read at least three keep-alives in ' + SURVIVAL_MS + ' ms, and read ' + keepAlives.length)
    const longest = Math.max(...gaps(seen))
    assert.ok(longest < CLIENT_READ_TIMEOUT_MS,
      'no silence at the client outlived its read timeout: the longest was ' + longest + ' ms')
    assert.deepEqual(clientErrors, [])
  })
})

// The cadence a client depends on is a fact, and this holds it: the interval the leg
// writes at leaves room for two lost frames inside one client read timeout, which is
// what makes a busy lane's late frame harmless. It is stated with the constant it
// holds (src/legs/live-front.js), and docs/telemetry.md names that constant where it
// documents the counter the writes move.
// The page names the counter and the constant behind it, so the number an operator reads
// in the heartbeat leads to the cadence that wrote it.
test('#1205 docs/telemetry.md names the counter and the cadence that writes it', () => {
  const page = fs.readFileSync(new URL('../../docs/telemetry.md', import.meta.url), 'utf8')
  assert.ok(page.includes('`front.pickerKeepAlives`'),
    'docs/telemetry.md documents the counter the heartbeat publishes (its front group names every field the leg counts)')
  assert.ok(page.includes('`PICKER_KEEPALIVE_INTERVAL_MS`'),
    'and names the constant this leg writes it on, rather than restating the number')
})

test('#1205 the keep-alive cadence is a third of the client read timeout', () => {
  assert.ok(Number.isInteger(PICKER_KEEPALIVE_INTERVAL_MS) && PICKER_KEEPALIVE_INTERVAL_MS > 0,
    'src/legs/live-front.js declares the picker keep-alive interval as a positive integer')
  assert.ok(PICKER_KEEPALIVE_INTERVAL_MS * 3 <= CLIENT_READ_TIMEOUT_MS,
    'three intervals fit inside one client read timeout, so two frames may be late or lost: ' +
      PICKER_KEEPALIVE_INTERVAL_MS + ' ms against ' + CLIENT_READ_TIMEOUT_MS + ' ms')
})
