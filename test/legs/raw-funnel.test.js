// The leg's clientbound write paths, counted off the source.
//
// #602: one funnel for a clientbound raw frame. "Every path that writes a clientbound
// configuration frame to a front client is one function" is not a claim a call can make: it
// is about the call sites that are not there yet. The unit tests beside this file drive the
// funnel; this one reads the leg and fails when a fourth writer appears, which is the
// failure that ticket was.
//
// #599 and #600: the rules those paths ask, stated once each. A source read is the only
// guard a claim about "no other writer" can have, and the same read holds "one predicate,
// one counter, one state rule" where a call would only show the paths that already exist.
//
// The idiom is the repo's own: read the file, count the literal, assert the count
// (test/ladder/rig.test.js, test/service/wire-leg-to-core.test.js).
//
// #1151 adds one behaviour, because a refusal can be counted by a source read and never run:
// one offline lane with one real protocol client, in play, where two writes of the same bytes
// are made — one that names nothing, and one that names the frame.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import mc from 'minecraft-protocol'

import { createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'
import { readConfigurationBaseline } from '../../src/legs/configuration-baseline.js'
import { settleUntil } from '../support/settle.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const LEG = path.join(ROOT, 'src', 'legs', 'live-front.js')
const count = (source, literal) => source.split(literal).length - 1

const VERSION = '26.2'
const NAME = 'Probe'
const BODY = 'sky:25565'
const KEEP_ALIVE_ID = 42n

test('#602 the leg has one raw funnel, and no second writer beside it', () => {
  const source = fs.readFileSync(LEG, 'utf8')

  assert.equal(count(source, 'function writeRawTo ('), 1,
    'the funnel is still one function in src/legs/live-front.js')

  // Every checked raw write is the funnel's own. A path that calls this directly takes
  // the wire check and none of the other per-socket checks writeRawTo makes (#602 named
  // three paths that did exactly that).
  assert.equal(count(source, 'emitCheckedRaw('), 1,
    'emitCheckedRaw is called once, inside writeRawTo: every other writer goes through the funnel')

  // And the funnel is the only thing that reaches the socket's own writer. Counted
  // with the member access, so the funnel's one call is the whole set: a second
  // client.writeRaw is a raw frame the leg wrote for itself, unchecked.
  assert.equal(count(source, '.writeRaw('), 1,
    'the socket writer is called once, inside emitCheckedRaw')

  // The landing is the path #602 was about, so it is read on its own rather than inferred
  // from the counts above: a landing that wrote a body's frame itself, as
  // `client.write('registry_data', …)` or through a writer of its own, would leave every
  // count above unchanged.
  const landing = source.slice(
    source.indexOf('function sendBodyConfiguration'),
    source.indexOf('function claimReport')
  )
  assert.ok(landing.length > 0, 'the seam this guard reads is still the leg\'s own')
  assert.equal(count(landing, 'writeRawTo('), 1, 'the landing writes its frames through the funnel')
  assert.equal(count(landing, 'emitCheckedRaw('), 0, 'and calls nothing beside it')
})

// #599 and #600: the two write paths take the same two rules, and each rule is stated
// once. A predicate is what a count can hold: a second statement of a condition is a
// second answer, and the pair agrees only until somebody edits one of them.
test('#599 one predicate for the phase finish, and the raw path asks it', () => {
  const source = fs.readFileSync(LEG, 'utf8')

  assert.equal(count(source, 'function refusesAfterFinish ('), 1,
    'the rule against a configuration frame after the phase finish is stated once, in the interceptor')

  // The funnel's own slice: from its signature to the one call that reaches the socket.
  const funnel = source.slice(
    source.indexOf('function writeRawTo ('),
    source.indexOf('const sent = emitCheckedRaw')
  )
  assert.ok(funnel.length > 0, 'the seam this guard reads is still the leg\'s own')
  assert.equal(count(funnel, 'finishSent'), 0,
    'the funnel does not read the interceptor\'s flag itself (#599: that was the second statement)')
  assert.equal(count(funnel, 'refusesAfterFinish'), 1, 'it asks the one predicate instead')

  // #599's criterion: the drop is counted as well as recorded. One counter, one writer.
  assert.equal(count(source, 'metrics.configFramesAfterFinish++'), 1,
    'the count is bumped in one function, so the count and the line cannot disagree')
  assert.equal(count(source, 'function recordAfterFinishDrop ('), 1,
    'and that function is the one both paths call')
})

// #969: the same shape for the round's other half. #541's rule refuses a
// configuration frame after the phase's finish; this one refuses a play frame while
// the round is opening. One predicate, both write paths, one counter.
test('#969 the round-opening rule is one predicate, and the raw path asks it', () => {
  const source = fs.readFileSync(LEG, 'utf8')

  assert.equal(count(source, 'function refusesWhileRoundOpening ('), 1,
    'the rule against a play frame written while the round opens is stated once, in the interceptor')

  const funnel = source.slice(
    source.indexOf('function writeRawTo ('),
    source.indexOf('const sent = emitCheckedRaw')
  )
  assert.ok(funnel.length > 0, 'the seam this guard reads is still the leg\'s own')
  assert.equal(count(funnel, 'refusesWhileRoundOpening'), 1, 'the funnel asks the one predicate')
  assert.equal(count(funnel, 'roundOpen'), 0, 'and reads no flag of its own (#599: that was the second statement)')

  // The wiring is a one-line predicate over the leg's own flag, so a typo in it would
  // leave every interceptor-level case green while the rule never fired on a connection.
  assert.equal(count(source, 'isRoundOpen: () => clients.get(client)?.pendingReconfiguration != null'), 1,
    'the leg arms the rule from the window the funnel already holds configuration frames in')

  assert.equal(count(source, 'metrics.playFramesDuringRoundOpening++'), 1,
    'the count is bumped in one function, so the count and the line cannot disagree')
  assert.equal(count(source, 'function recordRoundOpeningDrop ('), 1, 'and that function is the one both paths call')
})

// #600: the packet path takes the rule a packet object can take, and the one
// configuration frame the leg authored as a packet object stops being one.
test('#600 the packet-object path is refused by state, and the server dialog is a raw frame', () => {
  const source = fs.readFileSync(LEG, 'utf8')

  assert.equal(count(source, 'function refuseStateMismatch ('), 1, 'one state rule, two write paths')
  assert.equal(count(source, 'metrics.stateRefused++'), 1, 'and one count for it')

  const packetPath = source.slice(
    source.indexOf('function writePacketTo ('),
    source.indexOf('function writeRawTo (')
  )
  assert.ok(packetPath.length > 0, 'the seam this guard reads is still the leg\'s own')
  assert.equal(count(packetPath, 'refuseStateMismatch('), 1,
    'a packet object is refused in a state the client cannot parse, before the library writes it')

  const dialog = source.slice(
    source.indexOf('function sendServerDialog ('),
    source.indexOf('function handlePickerVerb (')
  )
  assert.ok(dialog.length > 0, 'the seam this guard reads is still the leg\'s own')
  assert.equal(count(dialog, 'writeRawTo('), 1, 'the server dialog is a raw frame the wire check sees')
  assert.equal(count(dialog, '.write('), 0, 'and no packet-object write is left beside it')
})

// #820: one predicate, one count, one line, on both of the leg's write paths. The rows above
// pin that shape for the state rule and the phase-finish rule; this one pins it for the
// socket's own answer, because deleting either call site is otherwise a silent regression:
// the predicate's own cases stay green and nothing else fails.
test('#820 the closed-socket refusal is one predicate, one count and one line on both write paths', () => {
  const source = fs.readFileSync(LEG, 'utf8')

  assert.equal(count(source, 'function closedSocketReason ('), 1,
    'the socket question is asked in one function')
  assert.equal(count(source, 'export const CLOSED_SOCKET_REASONS'), 1,
    'and its reasons are one closed set')
  assert.equal(count(source, 'function refuseClosedSocket ('), 1,
    'one function counts a refused frame and writes the line about it')
  assert.equal(count(source, 'metrics.clientboundSocketClosed++'), 1,
    'the count is bumped in one function, so the count and the line cannot disagree')
  assert.equal(count(source, "record(client, 'clientboundSocketClosed'"), 1,
    'and the line is written there too')
  assert.equal(count(source, 'refuseClosedSocket(client'), 2,
    "both of the leg's write paths ask it: the packet path and the raw funnel")

  // The raw half on the funnel's own slice, so a call moved out of the funnel into a helper
  // nobody calls is read as the regression it is.
  const funnel = source.slice(
    source.indexOf('function writeRawTo ('),
    source.indexOf('const sent = emitCheckedRaw')
  )
  assert.ok(funnel.length > 0, 'the seam this guard reads is still the leg\'s own')
  assert.equal(count(funnel, 'refuseClosedSocket(client'), 1,
    'the raw funnel asks it before it hands the frame to the socket')

  const packetPath = source.slice(
    source.indexOf('function writePacketTo ('),
    source.indexOf('function writeRawTo (')
  )
  assert.ok(packetPath.length > 0, 'the seam this guard reads is still the leg\'s own')
  assert.equal(count(packetPath, 'refuseClosedSocket(client'), 1,
    'and the packet path asks it before the library writes the packet object')
})

// #1151: a raw write says what it wrote. The per-frame checks this funnel asks all read the
// meta, and every one of them skips a write that named nothing: the policy backstop asks only
// a play or configuration frame, the state rule answers false for a null state, and the
// reconfiguration hold reads `meta?.state`. So the funnel asks for the meta first, beside the
// four refusals above and in the same shape: one predicate, one count, one line.
test('#1151 the missing-meta refusal is one predicate, one count and one line, asked first', () => {
  const source = fs.readFileSync(LEG, 'utf8')

  assert.equal(count(source, 'function refuseMissingMeta ('), 1,
    'the rule that a raw write names what it wrote is one predicate')
  assert.equal(count(source, 'metrics.clientboundMetaMissing++'), 1,
    'the count is bumped in one function, so the count and the line cannot disagree')
  assert.equal(count(source, "record(client, 'clientboundMetaMissing'"), 1,
    'and the line is written there too')

  const funnel = source.slice(
    source.indexOf('function writeRawTo ('),
    source.indexOf('const sent = emitCheckedRaw')
  )
  assert.ok(funnel.length > 0, 'the seam this guard reads is still the leg\'s own')
  assert.equal(count(funnel, 'refuseMissingMeta(client'), 1,
    'the funnel asks it once, so a nameless write is refused on the one path every raw frame takes')

  // And it is asked before the three checks that read the meta. A refusal placed after them
  // would leave a nameless write to whichever of them happened to tolerate a null, which is
  // the hole this ticket found.
  const refusedAt = funnel.indexOf('refuseMissingMeta(client')
  for (const check of ['mayCrossToFront(', 'refuseStateMismatch(client', 'pendingReconfiguration']) {
    const at = funnel.indexOf(check)
    assert.notEqual(at, -1, 'the funnel still asks ' + check + ', which is one of the checks the meta feeds')
    assert.ok(refusedAt < at,
      'the meta is asked before ' + check + ': a nameless write must be refused before a check that ' +
        'cannot read it is asked')
  }
})

// The behaviour: no client holds the body, so nothing is refused at all; the refusal is per
// socket, like the other five, and that grain is the funnel's. So the case drives one real
// channel, in play, and pairs two writes of the same bytes: one that names nothing, refused,
// and one that names the frame, delivered. A test that never lands a client would pass with a
// refusal that never runs.
test('#1151 a raw write that names nothing is refused and counted, and the same bytes named reach the client', async () => {
  await withLane(async ({ leg, keepAlives, lines, clientErrors }) => {
    const buffer = keepAliveFrame()
    const refusedBefore = leg.metrics.clientboundMetaMissing
    const policyBefore = leg.metrics.policyRefused
    const stateBefore = leg.metrics.stateRefused
    const deliveredBefore = leg.channels[0].delivered.frames
    const mark = lines.length

    assert.equal(leg.writeRaw(buffer), false,
      'a write that names no state and no frame never reaches the wire')
    assert.equal(leg.metrics.clientboundMetaMissing, refusedBefore + 1, 'and the leg counts the refusal')
    assert.equal(leg.metrics.policyRefused, policyBefore,
      'the policy is not asked: a frame that named a state it could not pass is a different cause')
    assert.equal(leg.metrics.stateRefused, stateBefore, 'nor is the state rule')
    assert.equal(leg.channels[0].delivered.frames, deliveredBefore,
      'the channel is told about no frame it did not receive')

    const recorded = lines.slice(mark).filter(line => line.event === 'clientboundMetaMissing').map(line => line.fields)
    assert.equal(recorded.length, 1, 'and the leg says so, once, on its own record')
    assert.deepEqual(
      { path: recorded[0].path, state: recorded[0].state, name: recorded[0].name },
      { path: 'raw', state: null, name: null },
      'the line names the absence rather than a frame: the two fields a frame would fill are null'
    )

    // Half a meta is the same absence and not the same evidence. A write that knew the phase
    // and forgot the frame is refused too, and its line keeps the half it was told, so an
    // operator reading the record can tell the two callers apart.
    const halfMark = lines.length
    assert.equal(leg.writeRaw(buffer, { state: 'play' }), false,
      'a write that names the state and no frame is refused')
    assert.equal(leg.metrics.clientboundMetaMissing, refusedBefore + 2, 'and counted')
    const half = lines.slice(halfMark).filter(line => line.event === 'clientboundMetaMissing').map(line => line.fields)
    assert.equal(half.length, 1, 'once')
    assert.deepEqual(
      { path: half[0].path, state: half[0].state, name: half[0].name },
      { path: 'raw', state: 'play', name: null },
      'and the line keeps the state the write gave, with the name it did not'
    )

    // The control, on the same socket and the same bytes: a write that says what it wrote
    // passes, so the refusal above is the absence and not the frame.
    assert.equal(leg.writeRaw(buffer, { state: 'play', name: 'keep_alive' }), true,
      'the same bytes named reach the client')
    await settleUntil(() => keepAlives.length === 1, 'the frame at the client', 15_000)
    assert.equal(leg.channels[0].delivered.frames, deliveredBefore + 1,
      'and the channel counts the frame its socket took')
    assert.equal(leg.metrics.clientboundMetaMissing, refusedBefore + 2, 'the named write is not a third refusal')
    assert.deepEqual(clientErrors, [], 'and the client read the frame')
  })
})

// One offline lane, one real client landed as a spectator of one body, so there is a channel
// to write to and a play state to write in. The rig is test/legs/closing-socket.test.js's.
async function withLane (run) {
  const baseline = readConfigurationBaseline()
  assert.notEqual(baseline, null, 'src/legs/configuration-baseline/26.2.json is committed')
  const lines = []
  const dialogs = []
  const keepAlives = []
  const clientErrors = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    configurationBaseline: baseline,
    pickerServers: () => ({ source: 'allowed', reason: null, rows: [{ name: BODY }] }),
    getSnapshotConfig: () => baseline.replayFrames,
    wireMode: 'off',
    log: (event, fields) => lines.push({ event, fields })
  })
  let bot = null
  try {
    const { port } = await leg.listen()
    leg.setLoginStartHandler(() => ({ allowed: true, picker: true }))
    leg.setSpectateBody(({ body }) => ({ watching: true, body }))
    leg.setSpectatorAttach(() => ({ watching: true }))
    leg.setConnectClaimedBody(() => ({ connected: true, warm: true }))
    leg.setCoreAttach(() => ({ attached: true, replayed: 0 }))
    bot = mc.createClient({
      host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
    })
    bot.on('error', error => clientErrors.push(String(error?.message ?? error)))
    bot.on('show_dialog', () => dialogs.push(true))
    bot.on('keep_alive', packet => keepAlives.push(packet))
    await settleUntil(
      () => leg.metrics.allowed === 1 && dialogs.length === 1,
      'the picker dialog at the client',
      15_000
    )

    const landing = leg.spectate({ username: NAME, body: BODY, server: BODY })
    assert.equal(landing.watching, true, 'the body lands the client it named: ' + JSON.stringify(landing))
    // The order the landing's own phase ends in: the client answers its finish, and the
    // spectator attach call-in follows it. Waiting for the call-in is what makes the socket
    // a play-state socket, which is the state both writes above need.
    await settleUntil(
      () => leg.channels.length === 1 && leg.metrics.spectatorJoins === 1,
      'the channel the landing opened, in play',
      15_000
    )
    assert.deepEqual(clientErrors, [], 'the landing wrote no frame the client could not read')

    return await run({ leg, keepAlives, clientErrors, lines })
  } finally {
    try { bot?.socket?.destroy() } catch { /* the client was already gone */ }
    await leg.close()
  }
}

// The frame both writes carry: one play-state frame as the wire carries it, built by the
// library's own serializer so the client decodes what this file wrote.
function keepAliveFrame () {
  return mc.createSerializer({ state: 'play', isServer: true, version: VERSION })
    .createPacketBuffer({ name: 'keep_alive', params: { keepAliveId: KEEP_ALIVE_ID } })
}

