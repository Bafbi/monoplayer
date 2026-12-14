// Transfer handling. The transfer frame never crosses to the front. With a
// client attached, the client keeps its connection and re-enters configuration
// with the target's state (#22); with nobody attached the puppet moves alone.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig } from '../../src/service/monoplayer.js'
import { pickSlug } from '../../src/core/picker.js'
import {
  followATransfer,
  makeCore,
  theBackendSendsItsJoin,
  theCompositionRootPointsTheLeg,
  warmACore
} from '../support/harness.js'

const PLAYER = '0d8ea4d6-0b44-472b-b0d3-bb3db38c2a44'
const BUFFER = name => Buffer.from(`backend:${name}`)
// The address every transfer in this file names, unless the case states another.
const MOVED_TO = Object.freeze({ host: 'sky-2.excalia.fr', port: 25565 })

// The kept connection (#22) is the default. The detach-path tests state it off,
// because that path still exists and a kept connection restores to it.
function makeSeamless (config = {}) {
  return makeCore({
    config: { ...config, transfer: { ...(config.transfer ?? {}), keepConnection: true } }
  })
}

function attach ({ frontLeg, core }) {
  frontLeg.loginStart({ name: 'Bafbi', uuid: PLAYER })
  const result = core.attachPlayer({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(result.attached, true)
  return result
}

function transfer (host = MOVED_TO.host, port = MOVED_TO.port) {
  return { name: 'transfer', buffer: BUFFER('transfer'), data: { host, port } }
}

// #628: pin the move views against an expected tuple written by the test, so
// the pin is not a comparison of two forwarders for the same getter. The lane
// row carries the coordinator's answer as one field.
function assertMoveViews (core, expected) {
  assert.deepEqual({
    sessionTransferring: core.session.transferring,
    phase: core.move.phase,
    kind: core.moveKind,
    restoring: core.restoring,
    clientReconfiguring: core.clientReconfiguring,
    targetLoginReady: core.targetLoginReady,
    laneMove: core.laneState().bodies[0].move
  }, {
    sessionTransferring: expected.sessionTransferring,
    phase: expected.phase,
    kind: expected.kind,
    restoring: expected.restoring,
    clientReconfiguring: expected.clientReconfiguring,
    targetLoginReady: expected.targetLoginReady,
    laneMove: { phase: expected.phase, kind: expected.kind, restorePending: expected.restoring }
  })
  const move = core.move
  if (move.phase === 'in_flight') assert.notEqual(move.kind, null, 'an in-flight move has a kind')
  if (move.phase === 'restored') {
    assert.equal(move.kind, null, 'a restored move is not in flight')
    assert.notEqual(move.snapshot, null, 'a restored move holds the snapshot it owes')
  }
  if (core.restoring) assert.notEqual(move.snapshot, null, 'a pending restore still holds its snapshot')
}

// The target answered: its configuration phase, the client's finish, then its
// play login and join state. The client keeps the connection it had.
function landOnTarget ({ backendLeg, frontLeg, core }) {
  backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  assert.equal(core.clientReconfiguring, true, 'the client re-entered configuration')
  backendLeg.deliver({ state: 'configuration', name: 'select_known_packs', data: {} })
  backendLeg.deliver({ state: 'configuration', name: 'finish_configuration', data: {} })
  frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(core.clientReconfiguring, false, 'the client is back in play')
  backendLeg.deliver({ state: 'play', name: 'login', data: { entityId: 7 } })
  backendLeg.deliver({ state: 'play', name: 'game_state_change', data: { reason: 13, gameMode: 0 } })
  backendLeg.deliver({ state: 'play', name: 'map_chunk', data: { x: 0, z: 0 } })
  backendLeg.deliver({ state: 'play', name: 'chunk_batch_finished', data: {} })
  assert.equal(core.session.state, 'attached')
}

// The refusal notice reaches the client as an advancement toast (#15): the add
// carries the text, and the removal names the id it added. The toast's own
// shape is proved in test/core/notice.test.js.
function assertNotice (frontLeg, pattern) {
  const frames = frontLeg.frames()
  const add = frames.at(-2)
  const remove = frames.at(-1)
  assert.equal(add.name, 'advancements')
  assert.equal(remove.name, 'advancements')
  const display = add.packet.advancementMapping[0].value.displayData
  assert.match(display.description.value.text.value, pattern)
  assert.deepEqual(remove.packet.identifiers, [add.packet.advancementMapping[0].key])
}

test('a followed transfer starts the client\'s configuration on the intent, before any dial', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  const framesBefore = rig.frontLeg.frames().length
  rig.backendLeg.deliver({ state: 'play', ...transfer() })

  assert.equal(rig.frontLeg.frames().length, framesBefore, 'the transfer frame never crosses')
  assert.equal(rig.core.metrics.transfersFollowed, 1)
  assert.equal(rig.core.metrics.transfersBlocked, 1)
  assert.equal(rig.core.metrics.transfersSeamless, 1)
  assert.equal(rig.backendLeg.ended, 1, 'the old backend leg is ended')
  assert.equal(rig.core.session.state, 'transferring')
  assert.equal(rig.core.attached, true, 'the client keeps its connection')
  assert.deepEqual(rig.frontLeg.endReasons(), [], 'no kick for a move the client can follow')
  assert.equal(rig.core.cache.warm, false, 'the old session cache is gone')
  assert.equal(rig.clock.pending, 2, 'one reconnect and one configuration deadline')

  // #87: the loading screen starts on the intent, not on the target's first
  // configuration frame. The human sees it before the dial, and the serverbound
  // frames of a dead play session stop being dropped.
  assert.deepEqual(rig.frontLeg.reconfigurations(), [{ reason: 'transfer' }])
  assert.equal(rig.core.metrics.reconfigurationsStarted, 1)
  assert.equal(rig.core.clientReconfiguring, true)
  assert.equal(rig.core.frontPlayReady, false)

  rig.clock.tick(1000)
  assert.equal(rig.events.length, 1)
  assert.deepEqual(rig.events[0].target, { host: 'sky-2.excalia.fr', port: 25565 })

  // The target's first configuration frame is relayed in the client's own
  // configuration state; the round already started, so this is not a second one.
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  assert.deepEqual(rig.frontLeg.reconfigurations(), [{ reason: 'transfer' }])
  assert.equal(rig.core.metrics.reconfigurationsStarted, 1)
  const relayed = rig.frontLeg.frames().slice(framesBefore)
  assert.deepEqual(relayed.map(frame => frame.name), ['registry_data'])
  assert.equal(relayed[0].meta.state, 'configuration')
})

// #1015: the other half of the transfer decision. A claim whose driver followed the move
// keeps it: the driver is in the same body, the body keeps its own name, and the claim is
// what keeps that body alive through a later fault (#261). Releasing it here would pass
// every other case in this change, so this is the one that holds the predicate.
test('#1015 a transfer on the kept connection keeps the driver\'s claim', async () => {
  const rig = makeSeamless({ picker: true })
  const TARGET = { host: '127.0.0.1', port: 25566 }
  const body = pickSlug(TARGET.host + ':' + TARGET.port)
  const dial = rig.core.connectClaimedBody({ body, target: TARGET })
  await Promise.resolve()
  warmACore(rig)
  rig.clock.tick(50)
  assert.equal((await dial).connected, true, 'the fixture body lands')

  // The claim, and the driver standing in the body it names.
  rig.frontLeg.claim(body, { name: 'Pilot' })
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  assert.equal(rig.core.session.state, 'transferring', 'the client keeps its connection')
  rig.clock.tick(1000)
  assert.deepEqual(rig.events.at(-1).target, { host: 'sky-2.excalia.fr', port: 25565 })

  // The same body on another server: the hold is the driver's and the driver is in it, so
  // the claim it names is still the one that keeps the body alive.
  assert.equal(rig.frontLeg.claimOn(body).name, 'Pilot', 'the claim is still the driver\'s')
  assert.equal(rig.core.claimedBody, body, 'and the body keeps its own name across the move')
})

test('a dial the target closes before its first frame is retried, not read as the target dying', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)
  const before = rig.core.cache.snapshot()

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  assert.equal(rig.events.length, 1, 'the target is dialled')

  // #87: the target accepted the socket and closed it without sending a frame —
  // the race a transfer intent from the same account makes. The move is not
  // over: the follow budget owns the give-up, and the client keeps the round it
  // already started.
  rig.backendLeg.deliverEnd({ reason: 'socketClosed' })

  assert.equal(rig.core.moveKind, 'transfer', 'the move survives the closed dial')
  assert.equal(rig.core.clientReconfiguring, true, 'the client stays in its round')
  assert.equal(rig.core.session.state, 'transferring')
  assert.equal(rig.core.metrics.reconfigurationsRestored, 0, 'nothing to restore yet')
  assert.equal(rig.core.metrics.reconfigurationsStarted, 1, 'no second round')
  assert.deepEqual(rig.core.move.snapshot.prefix.map(f => f.name), before.prefix.map(f => f.name),
    'the held snapshot is untouched')

  // The next dial answers, and the move lands on the same round. The retry
  // backs off (1000 ms, then 2000 ms), so the second dial is one tick later.
  rig.clock.tick(2000)
  assert.equal(rig.events.length, 2, 'a second dial')
  landOnTarget(rig)
  assert.equal(rig.core.metrics.reconfigurationsCompleted, 1)
  assert.deepEqual(rig.frontLeg.reconfigurations(), [{ reason: 'transfer' }])
  assert.equal(rig.core.session.detachCount, 0)
})

test('the same connection lands on the target: configuration, finish, login, state', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)
  const mark = rig.frontLeg.frames().length

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  landOnTarget(rig)

  const crossed = rig.frontLeg.frames().slice(mark)
  const names = crossed.map(frame => frame.name)
  // The client's own start_configuration is the front leg's write, not a
  // relayed frame, so the first crossed frame is the target's configuration.
  assert.deepEqual(names.slice(0, 3), ['registry_data', 'select_known_packs', 'finish_configuration'])
  assert.ok(names.includes('login'), 'the target play login reaches the client')
  assert.ok(names.includes('game_state_change'))
  assert.ok(names.includes('map_chunk'))
  assert.equal(crossed.filter(frame => frame.name === 'transfer').length, 0)
  assert.equal(crossed.filter(frame => frame.name === 'login').length, 1, 'one play login')
  assert.equal(rig.core.metrics.reconfigurationsCompleted, 1)
  assert.equal(rig.core.metrics.reconfigurationsRestored, 0)
  assert.equal(rig.core.moveKind, null, 'the move is committed')
  assert.equal(rig.core.session.state, 'attached')
  assert.equal(rig.core.session.backendLogins, 2)
  assert.equal(rig.core.session.detachCount, 0, 'the client never detached')
  assert.deepEqual(rig.frontLeg.endReasons(), [])
})

test("#260 a move dials another body, and the target's frames land in that body's cache", () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)
  const sourceBody = pickSlug(rig.core.config.backend.host + ':' + rig.core.config.backend.port)
  const sourceCache = rig.core.cache
  assert.equal(rig.core.bodies.stats().count, 1, 'one body before the move')

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  const targetBody = pickSlug('sky-2.excalia.fr:25565')
  assert.notEqual(targetBody, sourceBody, 'the target is another server, so another body')
  assert.equal(rig.core.cache, rig.core.bodies.cacheFor(targetBody), 'the dial made the target body the served one')
  assert.notEqual(rig.core.cache, sourceCache, 'and its cache is not the source body\'s')

  landOnTarget(rig)

  // The target's join is in the target body's cache. The source body keeps the
  // empty cache its teardown left, and the session serves the target.
  assert.equal(rig.core.cache.snapshot().prefix.some(frame => frame.name === 'login'), true)
  assert.equal(rig.core.cache.warm, true)
  assert.equal(sourceCache.warm, false, 'the source body\'s session ended, so its cache went with it')
  assert.deepEqual(sourceCache.snapshot().prefix, [])
  assert.deepEqual([...rig.core.bodies.stats().bodies].sort(), [sourceBody, targetBody].sort())
})

test("#260 a failed move puts the snapshot back in its own body's cache, and releases the target's", () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)
  const sourceCache = rig.core.cache
  const before = sourceCache.snapshot()

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  const targetCache = rig.core.cache
  assert.notEqual(targetCache, sourceCache)
  // The target answers one frame, then dies: its body has state, and that state is
  // nobody's once the client is restored onto the source body.
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  rig.core.abortTransfer('target_unreachable')

  assert.equal(rig.core.cache, sourceCache, 'the session serves the source body again')
  assert.deepEqual(sourceCache.snapshot().prefix.map(frame => frame.name),
    before.prefix.map(frame => frame.name), 'the snapshot is back in the body it came from')
  assert.equal(sourceCache.warm, true)
  assert.equal(targetCache.warm, false, 'the target body\'s cache is released with its session')
  assert.deepEqual(targetCache.snapshot().prefix, [])
})

test('a target that never answers is restored on the round the intent opened', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)
  const before = rig.core.cache.snapshot()
  const mark = rig.frontLeg.frames().length

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  // The first dial is closed by the target before any frame, which is the case
  // the testbed cannot produce. The move survives it (see the dial test above).
  rig.backendLeg.deliverEnd({ reason: 'socketClosed' })
  assert.equal(rig.core.moveKind, 'transfer', 'the closed dial did not end the move')

  // The follow budget runs out: start-live aborts the target and no dial is
  // left, so the client is restored onto the snapshot the move kept.
  const outcome = rig.core.abortTransfer('target_unreachable')

  assert.equal(outcome.restored, true)
  assert.equal(rig.core.session.state, 'attached')
  assert.equal(rig.core.attached, true, 'the connection survived the move')
  // #87: the round opened on the intent, so the restore finishes it from the
  // pre-transfer snapshot instead of trusting a play state the client left.
  assert.deepEqual(rig.frontLeg.reconfigurations(), [{ reason: 'transfer' }])
  assert.equal(rig.core.metrics.reconfigurationsRestored, 1)
  assert.equal(rig.core.restoring, true, 'the aborted round is served from the snapshot')
  const restoredFrames = rig.frontLeg.frames().slice(mark)
  const restored = restoredFrames.map(frame => frame.name)
  assert.ok(restored.includes('registry_data'))
  assert.equal(restored.at(-1), 'finish_configuration')
  // #87: the finish is a configuration frame. Written as a packet it would be
  // serialized against the client's current state, where the name is a
  // different packet (play packet 0x00, bundle_delimiter) and never the end of
  // the round.
  assert.equal(restoredFrames.at(-1).kind, 'raw')
  assert.equal(restoredFrames.at(-1).meta.state, 'configuration')

  // The pre-transfer state is back in the cache, entry for entry, and nothing
  // tells the human about a failure while the client is still in configuration.
  assert.deepEqual(
    rig.core.cache.snapshot().prefix.map(frame => frame.name),
    before.prefix.map(frame => frame.name)
  )
  assert.equal(rig.core.cache.warm, true)
  assert.equal(rig.core.metrics.noticesSent, 0)

  rig.frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(rig.core.restoring, false)
  assertNotice(rig.frontLeg, /could not be reached/i)
  assert.equal(rig.core.metrics.noticesSent, 1)
})

test('a target that dies mid-reconfiguration restores the previous configuration and state', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)
  const mark = rig.frontLeg.frames().length

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  // The target answers once, so the client is already in configuration.
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  assert.equal(rig.core.clientReconfiguring, true)
  rig.backendLeg.deliverEnd({ reason: 'target_lost' })

  assert.equal(rig.core.session.state, 'attached')
  assert.equal(rig.core.attached, true, 'the connection survived the failed target')
  assert.equal(rig.core.metrics.reconfigurationsRestored, 1)
  assert.equal(rig.core.restoring, true, 'the old configuration round is being finished')

  // The aborted round is completed from the pre-transfer snapshot: the old
  // server's configuration frames, then the finish the client answers.
  const duringRestore = rig.frontLeg.frames().slice(mark).map(frame => frame.name)
  assert.ok(duringRestore.includes('registry_data'))
  assert.equal(duringRestore.at(-1), 'finish_configuration')

  // The client answers the finish, so it is in play on the restored state.
  rig.frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(rig.core.restoring, false)
  assert.equal(rig.core.clientReconfiguring, false)
  assert.equal(rig.core.cache.warm, true, 'the pre-transfer cache is back')
  assertNotice(rig.frontLeg, /could not be reached/i)
  assert.equal(rig.core.metrics.reconfigurationsRestored, 1)
})

test('a move does not release the client into a target cache with no chunk data', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  // The target answers its configuration and its play login, and sends no
  // terrain — the case the testbed cannot produce, because its target warms in
  // five seconds. A client released here falls through an empty world.
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  rig.backendLeg.deliver({ state: 'configuration', name: 'finish_configuration', data: {} })
  rig.frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(rig.core.clientReconfiguring, false)
  const mark = rig.frontLeg.frames().length
  rig.backendLeg.deliver({ state: 'play', name: 'login', data: { entityId: 7 } })
  rig.backendLeg.deliver({ state: 'play', name: 'game_state_change', data: { reason: 13, gameMode: 0 } })

  assert.equal(rig.core.targetLoginReady, true)
  assert.equal(rig.core.moveKind, 'transfer', 'a cache with no chunk is not a world')
  assert.equal(rig.core.metrics.reconfigurationsCompleted, 0)
  assert.deepEqual(rig.frontLeg.frames().slice(mark), [], 'nothing is released to the client')
  assert.equal(rig.core.session.detachCount, 0, 'the client keeps its connection while it waits')
  assertMoveViews(rig.core, {
    sessionTransferring: false,
    phase: 'in_flight',
    kind: 'transfer',
    restoring: false,
    clientReconfiguring: false,
    targetLoginReady: true
  })

  // The first terrain frame releases it, with the state the cache holds.
  rig.backendLeg.deliver({ state: 'play', name: 'map_chunk', data: { x: 0, z: 0 } })
  assert.equal(rig.core.metrics.reconfigurationsCompleted, 1)
  assert.equal(rig.core.moveKind, null)
  assertMoveViews(rig.core, {
    sessionTransferring: false,
    phase: 'idle',
    kind: null,
    restoring: false,
    clientReconfiguring: false,
    targetLoginReady: false
  })
  assert.ok(rig.frontLeg.frames().slice(mark).some(frame => frame.name === 'login'),
    'the release replays the target login')
})

test('the restored cache is released once, on the dial that follows the restore', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  rig.core.abortTransfer('target_unreachable')
  assert.equal(rig.core.restoring, true)
  rig.frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(rig.core.cache.stats().chunkFrames, 1, 'the snapshot is back in the cache')
  assert.equal(rig.core.move.restored, true)

  // The dial after a restore starts a fresh backend session: the cache it will
  // fill must not append to the snapshot the client is holding. That release
  // happens once, not on every later reconnect.
  rig.clock.tick(2000) // the retry backs off: 1000 ms, then 2000 ms
  assert.equal(rig.events.length, 2)
  assert.equal(rig.core.cache.stats().chunkFrames, 0, 'the snapshot was released for the new session')
  assert.equal(rig.core.move.restored, false, 'the restored phase is consumed, not sticky')
})

// #1116: the restore's reconnect can activate the configured backend's body while the
// client is still in the restore round. The reconnect fills that body's cache with the
// base join, so the cache must not become the source of the held replay.
test('#1116 a restore after a failed second hop replays the held snapshot, not the live cache', () => {
  const rig = makeSeamless()
  warmACore(rig)
  const attached = attach(rig)
  const attachCut = rig.core.cache.snapshot()

  // First hop: base -> sky-2, so the second move's source body is sky-2.
  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  landOnTarget(rig)
  rig.backendLeg.deliver({
    state: 'play',
    name: 'abilities',
    buffer: BUFFER('sky2-abilities'),
    data: {}
  })

  // Second hop: sky-2 -> sky-3. The target dials and closes before a frame, so the
  // follow gives up and the client is restored onto sky-2.
  rig.backendLeg.deliver({ state: 'play', ...transfer('sky-3.excalia.fr', 25565) })
  rig.clock.tick(2000)
  rig.backendLeg.deliverEnd({ reason: 'socketClosed' })
  const mark = rig.frontLeg.frames().length
  const aborted = rig.core.abortTransfer('target_unreachable')
  assert.equal(aborted.restored, true)
  assert.equal(rig.core.restoring, true)

  // The restore's reconnect dials the configured backend and its join warms the base
  // body's cache before the client answers the restore's finish. That cache does not
  // hold sky-2's abilities.
  const before = rig.events.length
  rig.clock.tick(rig.core.config.reconnect.delayMs * 8)
  assert.equal(rig.events.length, before + 1, 'the restore reconnect fired')
  const base = { host: rig.core.config.backend.host, port: rig.core.config.backend.port }
  theCompositionRootPointsTheLeg(rig, base, { transfer: false })
  theBackendSendsItsJoin(rig.backendLeg, { config: ['registry_data'], play: ['login'], marker: true })
  assert.equal(rig.core.cache.snapshot().latest.some(frame => frame.name === 'abilities'), false,
    'the live base cache does not hold sky-2 abilities')

  // #1116: a reconfiguration arriving during the restore replay is ignored.
  const basePrefixBefore = rig.core.cache.snapshot().prefix.map(frame => frame.name)
  rig.backendLeg.deliver({ state: 'play', name: 'start_configuration', buffer: BUFFER('start_configuration'), data: {} })
  assert.equal(rig.core.moveKind, null, 'a reconfiguration during the restore replay is ignored')
  assert.equal(rig.core.restoring, true, 'the restore replay is still pending')
  assert.deepEqual(rig.core.cache.snapshot().prefix.map(frame => frame.name), basePrefixBefore,
    'the restore round does not reset the cache')
  assert.equal(rig.core.move.snapshot.latest.some(frame => frame.buffer.toString() === BUFFER('sky2-abilities').toString()), true,
    'the held restore snapshot survives the reconfiguration')

  const beforeRestore = rig.frontLeg.frames().slice(mark).filter(frame => frame.name === 'abilities')
  assert.deepEqual(beforeRestore, [], 'no abilities frame arrives before the restore replay')
  const restoreMark = rig.frontLeg.frames().length
  rig.frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  const replayed = rig.frontLeg.frames().slice(restoreMark).filter(frame => frame.name === 'abilities')
  assert.deepEqual(replayed.map(frame => frame.buffer.toString()), [BUFFER('sky2-abilities').toString()],
    'the restore replays the held snapshot frame the live cache does not hold')
  assert.deepEqual(attached.snapshot.prefix, attachCut.prefix,
    'the replay result carries the snapshot it replayed')

  // #1248: the next reconfiguration binds the active base cache, not sky-2's.
  const basePrefix = rig.core.cache.snapshot().prefix.map(frame => frame.name)
  rig.backendLeg.deliver({ state: 'play', name: 'start_configuration', buffer: BUFFER('start_configuration'), data: {} })
  assert.equal(rig.core.moveKind, 'reconfigure')
  assert.deepEqual(rig.core.move.snapshot.prefix.map(frame => frame.name), basePrefix,
    'the reconfiguration snapshots the active base body')
})

// #1248: a start_configuration after a completed followed transfer binds the active
// body's cache, not the body the transfer left.
test('#1248 a reconfiguration after a completed followed transfer snapshots the active body', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  landOnTarget(rig)
  rig.backendLeg.deliver({
    state: 'play',
    name: 'abilities',
    buffer: BUFFER('sky2-abilities'),
    data: {}
  })
  const activePrefix = rig.core.cache.snapshot().prefix.map(frame => frame.name)
  assert.ok(activePrefix.includes('login'), 'the active body cache holds its join')

  rig.backendLeg.deliver({ state: 'play', name: 'start_configuration', buffer: BUFFER('start_configuration'), data: {} })
  assert.equal(rig.core.moveKind, 'reconfigure')
  assert.deepEqual(rig.core.move.snapshot.prefix.map(frame => frame.name), activePrefix,
    'the reconfiguration snapshots the active body the transfer landed on')
  assert.equal(
    rig.core.move.snapshot.latest.some(frame => frame.buffer.toString() === BUFFER('sky2-abilities').toString()),
    true,
    'the held snapshot carries the active body abilities'
  )
})

test('start_configuration re-enters configuration on the same connection', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)
  const mark = rig.frontLeg.frames().length

  rig.backendLeg.deliver({ state: 'play', name: 'start_configuration', buffer: BUFFER('start_configuration'), data: {} })
  assert.equal(rig.backendLeg.ended, 0, 'the puppet leg is not ended')
  assert.equal(rig.core.session.state, 'transferring')
  assert.equal(rig.core.moveKind, 'reconfigure')
  assert.equal(rig.core.attached, true)
  assert.equal(rig.core.cache.warm, false, 'the restarted phase is a new session state')
  assert.deepEqual(rig.frontLeg.endReasons(), [])
  // #87: the round starts on the intent here too.
  assert.deepEqual(rig.frontLeg.reconfigurations(), [{ reason: 'reconfigure' }])
  assert.equal(rig.core.metrics.reconfigurationsStarted, 1)
  assertMoveViews(rig.core, {
    sessionTransferring: true,
    phase: 'in_flight',
    kind: 'reconfigure',
    restoring: false,
    clientReconfiguring: true,
    targetLoginReady: false
  })

  // The restarted phase arrives on the same leg; the client follows it.
  landOnTarget(rig)
  assert.equal(rig.core.metrics.reconfigurationsCompleted, 1)
  assert.deepEqual(rig.frontLeg.reconfigurations(), [{ reason: 'reconfigure' }])
  const names = rig.frontLeg.frames().slice(mark).map(frame => frame.name)
  assert.ok(names.includes('registry_data'))
  assert.ok(names.includes('login'))
  assert.equal(rig.core.session.state, 'attached')
  assert.equal(rig.core.session.detachCount, 0)
})

test('a followed transfer while detached still moves the puppet and sends no notice', () => {
  const rig = makeSeamless()
  warmACore(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  assert.equal(rig.frontLeg.frames().length, 0)
  assert.equal(rig.frontLeg.endReasons().length, 0)
  assert.equal(rig.core.metrics.transfersFollowed, 1)
  assert.equal(rig.core.metrics.transfersSeamless, 0)
  assert.equal(rig.core.session.state, 'reconnecting')
  assert.equal(rig.core.cache.snapshot().generic.some(frame => frame.name === 'transfer'), false)

  rig.clock.tick(1000)
  assert.deepEqual(rig.events[0].target, { host: 'sky-2.excalia.fr', port: 25565 })
})

test('follow disabled keeps the session and sends the refusal notice', () => {
  const rig = makeSeamless({ transfer: { follow: false } })
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  assert.equal(rig.core.metrics.transfersFollowed, 0)
  assert.equal(rig.core.metrics.transfersRefused, 1)
  assert.equal(rig.backendLeg.ended, 0)
  assert.equal(rig.core.session.state, 'attached')
  assertNotice(rig.frontLeg, /could not follow/i)
})

test('an invalid target is refused without ending the session', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', name: 'transfer', buffer: BUFFER('transfer'), data: { host: '', port: 0 } })
  assert.equal(rig.core.metrics.transfersRefused, 1)
  assert.equal(rig.backendLeg.ended, 0)
  assertNotice(rig.frontLeg, /could not follow/i)
})

test('a repeated target is refused as a loop after a completed move', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer('sky-2.excalia.fr', 25565) })
  rig.clock.tick(1000)
  assert.deepEqual(rig.events[0].target, { host: 'sky-2.excalia.fr', port: 25565 })
  landOnTarget(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer('sky-2.excalia.fr', 25565) })
  assert.equal(rig.core.metrics.transfersFollowed, 1)
  assert.equal(rig.core.metrics.transfersRefused, 1)
  assert.equal(rig.backendLeg.ended, 1, 'the refused transfer does not end the leg again')
  assertNotice(rig.frontLeg, /could not follow/i)
})

test('the chain limit refuses the hop beyond it', () => {
  const rig = makeSeamless({ transfer: { chainLimit: 1 } })
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer('a.excalia.fr', 25565) })
  rig.clock.tick(1000)
  landOnTarget(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer('b.excalia.fr', 25565) })
  assert.equal(rig.core.metrics.transfersFollowed, 1)
  assert.equal(rig.core.metrics.transfersRefused, 1)
  assertNotice(rig.frontLeg, /could not follow/i)
})

test('connection-control frames are blocked in both states', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  const before = rig.frontLeg.frames().length
  for (const name of ['kick_disconnect', 'cookie_request', 'store_cookie', 'hide_message']) {
    rig.backendLeg.deliver({ state: 'play', name, buffer: BUFFER(name), data: {} })
  }
  assert.equal(rig.frontLeg.frames().length, before)

  for (const name of ['disconnect', 'cookie_request', 'store_cookie']) {
    rig.backendLeg.deliver({ state: 'configuration', name, buffer: BUFFER(name), data: {} })
  }
  assert.equal(rig.frontLeg.frames().length, before)
  assert.equal(rig.core.cache.snapshot().config.length, 1, 'only registry_data was cacheable')
  assert.equal(rig.core.cache.snapshot().generic.some(f => ['show_dialog', 'store_cookie'].includes(f.name)), false)
})

test('#16 a control dialog crosses while connection control stays contained', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)
  const before = rig.frontLeg.frames().length

  // Play dialogs reach the human (#16). A configuration gate does not: this
  // client is in play, so the gate waits for a client in configuration.
  for (const name of ['show_dialog', 'clear_dialog']) {
    rig.backendLeg.deliver({ state: 'play', name, buffer: BUFFER(name), data: {} })
  }
  rig.backendLeg.deliver({ state: 'configuration', name: 'code_of_conduct', buffer: BUFFER('coc'), data: {} })

  const crossed = rig.frontLeg.frames().slice(before).map(frame => frame.name)
  assert.deepEqual(crossed, ['show_dialog', 'clear_dialog'])
  // A dialog is neither ordinary state nor an attach replay: the pending
  // holder keeps the one copy, so a replay can never deliver a stale one.
  const snapshot = rig.core.cache.snapshot()
  const cachedNames = [
    ...snapshot.config, ...snapshot.generic, ...snapshot.latest
  ].map(frame => frame.name)
  assert.equal(cachedNames.some(name => ['show_dialog', 'clear_dialog', 'code_of_conduct'].includes(name)), false)
  assert.equal(rig.core.pendingDialog.peek().name, 'code_of_conduct', 'the withheld gate is still pending')
})

test('login is cached for replay but never relayed into a live session', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  const before = rig.frontLeg.frames().length
  rig.backendLeg.deliver({ state: 'play', name: 'login', buffer: BUFFER('login'), data: { entityId: 42 } })
  assert.equal(rig.frontLeg.frames().length, before)
  assert.equal(rig.core.cache.snapshot().generic.some(f => f.name === 'login'), true)
})

test('ping_response is relayed live but never cached', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  const before = rig.frontLeg.frames().length
  rig.backendLeg.deliver({ state: 'play', name: 'ping_response', buffer: BUFFER('ping_response'), data: { id: 7n } })
  const live = rig.frontLeg.frames().slice(before)
  assert.deepEqual(live.map(f => f.name), ['ping_response'])
  assert.equal(rig.core.cache.snapshot().generic.some(f => f.name === 'ping_response'), false)
})

test('configuration transfer is blocked and configuration ping is answered per-leg', () => {
  const rig = makeSeamless()
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })

  rig.backendLeg.deliver({ state: 'configuration', name: 'transfer', buffer: BUFFER('transfer'), data: { host: 'x.invalid', port: 1 } })
  assert.equal(rig.core.metrics.transfersBlocked, 1)
  assert.equal(rig.core.metrics.transfersFollowed, 0, 'v1 does not follow configuration transfers')
  assert.equal(rig.frontLeg.frames().length, 0)
  assert.equal(rig.core.cache.snapshot().config.some(f => f.name === 'transfer'), false)

  rig.backendLeg.deliver({ state: 'configuration', name: 'ping', buffer: BUFFER('ping'), data: { id: 7 } })
  const pong = rig.backendLeg.packetWrites().find(p => p.name === 'pong' && p.packet.id === 7)
  assert.ok(pong, 'the puppet leg answers its own configuration ping')
  assert.equal(rig.core.cache.snapshot().config.some(f => f.name === 'ping'), false)
})

test('a target that dies after its play login still restores the configuration round', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)
  const mark = rig.frontLeg.frames().length

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  // The target's play login lands while the client is still finishing the
  // configuration round, so the move is not committed yet; the target dies in
  // that window.
  rig.backendLeg.deliver({ state: 'play', name: 'login', data: { entityId: 7 } })
  assert.equal(rig.core.session.state, 'attached')
  assert.equal(rig.core.moveKind, 'transfer', 'the move is not committed yet')
  assert.equal(rig.core.clientReconfiguring, true)
  rig.backendLeg.deliverEnd({ reason: 'target_lost_after_login' })

  assert.equal(rig.core.metrics.reconfigurationsRestored, 1)
  assert.equal(rig.core.attached, true, 'the client keeps its connection')
  assert.equal(rig.core.session.detachCount, 0)
  // The round is still open on the client, so the restore finishes it from the
  // snapshot instead of opening a second one.
  assert.equal(rig.frontLeg.reconfigurations().length, 1)
  assert.equal(rig.core.restoring, true)
  const names = rig.frontLeg.frames().slice(mark).map(frame => frame.name)
  assert.equal(names.at(-1), 'finish_configuration')
  rig.frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(rig.core.restoring, false)
  assertNotice(rig.frontLeg, /could not be reached/i)
})

test('a target that dies after the client finished is restored through a new round', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  rig.backendLeg.deliver({ state: 'configuration', name: 'finish_configuration', data: {} })
  rig.frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(rig.core.clientReconfiguring, false)

  rig.backendLeg.deliverEnd({ reason: 'target_lost' })
  assert.equal(rig.core.metrics.reconfigurationsRestored, 1)
  assert.equal(rig.core.attached, true)
  assert.equal(rig.frontLeg.reconfigurations().length, 2, 'one more configuration round')
  assert.equal(rig.core.restoring, true)
  rig.frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(rig.core.restoring, false)
  assert.equal(rig.core.session.state, 'attached')
  assertNotice(rig.frontLeg, /could not be reached/i)
})

test('a stalled reconfiguration is restored when its deadline passes', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  // The target sends its first configuration frame and then nothing.
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  assert.equal(rig.core.clientReconfiguring, true)
  assert.equal(rig.clock.pending, 1, 'the configuration round has a deadline')

  rig.clock.tick(30_000)
  assert.equal(rig.core.metrics.reconfigurationsRestored, 1)
  assert.equal(rig.core.session.state, 'attached')
  assert.equal(rig.core.attached, true)
  assert.equal(rig.core.restoring, true, 'the aborted round is served from the snapshot')
})

test('a transfer during the client\'s own configuration is refused, not half-served', () => {
  const rig = makeSeamless()
  // An early attach: the puppet logs in while the client is still configuring,
  // so the session is attached but no play frame may reach the client yet.
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  rig.frontLeg.loginStart({ name: 'Bafbi', uuid: PLAYER })
  const attached = rig.core.attachConfiguringPlayer({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(attached.attached, true)
  rig.backendLeg.deliver({ state: 'play', name: 'login', data: { entityId: 42 } })
  assert.equal(rig.core.frontPlayReady, false)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  assert.equal(rig.core.metrics.transfersRefused, 1)
  assert.equal(rig.core.metrics.transfersSeamless, 0)
  assert.equal(rig.core.session.state, 'attached')
  assert.equal(rig.core.moveKind, null)
})

test('the reconfiguration deadline is configurable and validated', () => {
  assert.equal(loadConfig().transfer.reconfigureTimeoutMs, 30_000)
  assert.equal(loadConfig({ transfer: { reconfigureTimeoutMs: 0 } }).transfer.reconfigureTimeoutMs, 0)
  assert.equal(loadConfig({ transfer: { reconfigureTimeoutMs: 5000 } }).transfer.reconfigureTimeoutMs, 5000)
  assert.throws(() => loadConfig({ transfer: { reconfigureTimeoutMs: -1 } }), /reconfigureTimeoutMs/)
  assert.throws(() => loadConfig({ transfer: { reconfigureTimeoutMs: 'soon' } }), /reconfigureTimeoutMs/)
})

test('#628 the move views read one coordinator record across the lifecycle', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)
  assertMoveViews(rig.core, {
    sessionTransferring: false,
    phase: 'idle',
    kind: null,
    restoring: false,
    clientReconfiguring: false,
    targetLoginReady: false
  })

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  assertMoveViews(rig.core, {
    sessionTransferring: true,
    phase: 'in_flight',
    kind: 'transfer',
    restoring: false,
    clientReconfiguring: true,
    targetLoginReady: false
  })
  assert.equal(rig.core.move.attemptId, 1, 'the record names the attempt')
  assert.equal(rig.core.move.origin,
    pickSlug(rig.core.config.backend.host + ':' + rig.core.config.backend.port),
    'the record holds the body the move started on')

  rig.clock.tick(1000)
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  assertMoveViews(rig.core, {
    sessionTransferring: true,
    phase: 'in_flight',
    kind: 'transfer',
    restoring: false,
    clientReconfiguring: true,
    targetLoginReady: false
  })
  assert.ok(rig.core.move.deadline > rig.clock.now(), 'the record holds the configuration deadline')

  rig.backendLeg.deliverEnd({ reason: 'target_lost' })
  assertMoveViews(rig.core, {
    sessionTransferring: false,
    phase: 'restored',
    kind: null,
    restoring: true,
    clientReconfiguring: true,
    targetLoginReady: false
  })

  rig.frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  assertMoveViews(rig.core, {
    sessionTransferring: false,
    phase: 'idle',
    kind: null,
    restoring: false,
    clientReconfiguring: false,
    targetLoginReady: false
  })
  assert.equal(rig.core.move.restored, true, 'the next dial still owes the cache reset')
})

test('a restore round the client never finishes detaches it at the deadline', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  // The target dies, so the restore round starts and the client never answers.
  rig.backendLeg.deliverEnd({ reason: 'target_lost' })
  assert.equal(rig.core.restoring, true)
  assert.ok(rig.clock.pending >= 1, 'the restore round has a deadline')

  rig.clock.tick(30_000)
  assert.equal(rig.core.restoring, false)
  assert.equal(rig.core.attached, false)
  assert.equal(rig.core.session.state, 'detached')
  assert.equal(rig.core.move.snapshot, null, 'the held snapshot is released')
  // #1258: detaching at the deadline leaves the move's client flags cleared,
  // not at their move-time values.
  assert.equal(rig.core.clientReconfiguring, false)
  assert.equal(rig.core.targetLoginReady, false)
  assert.equal(rig.core.move.clientLeftPlay, false)
  assertMoveViews(rig.core, {
    sessionTransferring: false,
    phase: 'idle',
    kind: null,
    restoring: false,
    clientReconfiguring: false,
    targetLoginReady: false
  })
  assert.match(String(rig.frontLeg.endReasons().at(-1)?.reason), /transfer_restore_timeout/)
})

// #628: a detach mid-move completes both the move and the session before the
// reconfigurationAbandoned log reaches a listener.
test('#628 a detach mid-move abandons the move and the session before its log', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)
  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  assert.equal(rig.core.session.transferring, true)

  let seen = null
  rig.core.on('log', ({ line }) => {
    const record = JSON.parse(line)
    if (record.event !== 'reconfigurationAbandoned') return
    seen = {
      state: rig.core.session.state,
      lane: rig.core.laneState().bodies[0]
    }
  })

  rig.core.detachPlayer({ reason: 'player_quit' })

  assert.ok(seen, 'the abandonment was logged')
  assert.equal(seen.state, 'detached')
  assert.equal(seen.lane.state, 'detached')
  assert.deepEqual(seen.lane.move, { phase: 'idle', kind: null, restorePending: false })
  assertMoveViews(rig.core, {
    sessionTransferring: false,
    phase: 'idle',
    kind: null,
    restoring: false,
    clientReconfiguring: false,
    targetLoginReady: false
  })
})

// #628/#1116: a returning backend that dies before the client answers the
// restore finish is an ordinary teardown. It discards the pending restore too,
// so its snapshot, deadline and client flags do not outlive the client.
test('#628 an ordinary teardown discards a pending restore before its deadline', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  // First hop lands on sky-2, then a second hop fails and restores sky-2.
  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  landOnTarget(rig)
  rig.backendLeg.deliver({ state: 'play', ...transfer('sky-3.excalia.fr', 25565) })
  rig.clock.tick(2000)
  rig.backendLeg.deliverEnd({ reason: 'socketClosed' })
  assert.equal(rig.core.abortTransfer('target_unreachable').restored, true)
  assert.equal(rig.core.restoring, true)

  // The restore reconnect dials the base and its join lands before the client
  // finishes the restore round.
  rig.clock.tick(rig.core.config.reconnect.delayMs * 8)
  const base = { host: rig.core.config.backend.host, port: rig.core.config.backend.port }
  theCompositionRootPointsTheLeg(rig, base, { transfer: false })
  theBackendSendsItsJoin(rig.backendLeg, { config: ['registry_data'], play: ['login'], marker: true })
  assert.equal(rig.core.restoring, true, 'the client has not answered the restore finish')
  assert.notEqual(rig.core.move.snapshot, null)

  // The returning backend disconnects while the restore is still pending.
  rig.backendLeg.deliverEnd({ reason: 'base_lost' })
  assertMoveViews(rig.core, {
    sessionTransferring: false,
    phase: 'idle',
    kind: null,
    restoring: false,
    clientReconfiguring: false,
    targetLoginReady: false
  })
  assert.equal(rig.core.move.snapshot, null, 'the pending restore snapshot is released')
  assert.equal(rig.core.move.clientLeftPlay, false)
  assert.equal(rig.core.move.deadline, null, 'the restore deadline is cleared')
  const endsAfterTeardown = rig.frontLeg.endReasons().length

  // The old restore deadline cannot fire an end a second time.
  rig.clock.tick(30_000)
  assert.equal(rig.frontLeg.endReasons().length, endsAfterTeardown,
    'the old restore deadline is gone, not left to end a replacement client')
})

test('with the kept connection off, a transfer detaches and rejoins', () => {
  const rig = makeCore({ config: { transfer: { keepConnection: false } } })
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  assert.equal(rig.core.metrics.transfersFollowed, 1)
  assert.equal(rig.core.metrics.transfersSeamless, 0)
  assert.equal(rig.core.session.state, 'reconnecting')
  assert.equal(rig.core.attached, false)
  assert.match(String(rig.frontLeg.endReasons().at(-1)?.reason), /moving/i)
  assert.equal(rig.clock.pending, 1, 'exactly one reconnect')

  rig.clock.tick(1000)
  assert.deepEqual(rig.events[0].target, { host: 'sky-2.excalia.fr', port: 25565 })
  assert.deepEqual(rig.frontLeg.reconfigurations(), [])
})

test('with the kept connection off, a reconfiguration detaches and reconnects', () => {
  const rig = makeCore({ config: { transfer: { keepConnection: false } } })
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', name: 'start_configuration', buffer: BUFFER('start_configuration'), data: {} })
  assert.equal(rig.core.metrics.reconfigurationsStarted, 0)
  assert.equal(rig.backendLeg.ended, 1, 'the puppet leg is ended on purpose')
  assert.equal(rig.core.session.state, 'attached', 'the end handler has not fired yet')

  rig.backendLeg.deliverEnd({ reason: 'backend_reconfigure' })
  assert.equal(rig.core.cache.warm, false, 'the dead session cache is reset')
  assert.equal(rig.core.session.state, 'reconnecting')
  assert.equal(rig.clock.pending, 1, 'exactly one reconnect')
  assert.match(String(rig.frontLeg.endReasons().at(-1)?.reason), /reconfigured this session/i)
})

// #1095: the pack the old server pushed, under the uuid the issue's sequence names. One
// frame, one uuid, and the puppet answered it because nobody was there to.
const PACK = Object.freeze({
  state: 'play',
  name: 'add_resource_pack',
  buffer: Buffer.from('pack:c1ee6e3e'),
  data: {
    uuid: 'c1ee6e3e-0000-4000-8000-00000000c1ee',
    url: 'https://example.invalid/c1ee6e3e.zip',
    hash: '',
    forced: false,
    prompt: null
  }
})

// #1095: the issue's sequence, in order. The old server pushed a pack once, on the connection
// it held, and the puppet answered it. Then the server moved the session and the lane
// followed, with the client detached and rejoining — the kept connection off, as the issue's
// own log shows it. A transfer's target keeps its own idea of what the player has loaded and
// pushes nothing on the new connection, so the copy the lane holds is the only copy there is:
// a followed transfer is not a teardown, and this copy crosses it.
test('#1095 a followed transfer keeps the held pack, and the client that lands after it is offered it', async () => {
  const rig = makeCore({ config: { transfer: { keepConnection: false } } })
  warmACore(rig)

  rig.backendLeg.deliver(PACK)
  assert.equal(rig.core.pendingPacks.held, true, 'the puppet answered the pack, so the copy is the client\'s')

  await followATransfer(rig, MOVED_TO)
  assert.equal(rig.core.pendingPacks.held, true, 'a transfer is not a teardown: the held pack crosses it')
  assert.deepEqual(rig.core.pendingPacks.peek().map(entry => entry.uuid), [PACK.data.uuid])

  // The client that lands on the moved lane gets the pack, and the frame is the one the
  // old server sent: nothing re-encodes it on the way.
  const resentBefore = rig.core.metrics.resourcePacksResent
  attach(rig)
  assert.ok(rig.core.metrics.resourcePacksResent > resentBefore,
    'resourcePacksResent rises for the landing client')
  const offered = rig.frontLeg.frames().filter(frame => frame.name === 'add_resource_pack')
  assert.equal(offered.length, 1, 'the client was offered the pack once')
  assert.equal(offered[0].buffer.toString(), PACK.buffer.toString(), 'byte for byte, the frame the old server sent')
  assert.equal(rig.core.pendingPacks.held, true, 'and it stays held for the next client (#98)')
})

// #1095: the kept connection's first dial can close before a single frame — the race the
// move's own retry exists for — and that is a teardown while the transfer is still in flight.
// It keeps the pack too: the follow is not over, and the client that lands on the retry is
// still the one the pack belongs to.
test('#1095 a kept transfer whose first dial closes keeps the pack for the retry', () => {
  const rig = makeSeamless()
  warmACore(rig)
  rig.backendLeg.deliver(PACK)
  assert.equal(rig.core.pendingPacks.held, true, 'the puppet answered it, and the copy is held')

  attach(rig)
  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  assert.equal(rig.core.moveKind, 'transfer')
  rig.clock.tick(1000)
  rig.backendLeg.deliverEnd({ reason: 'socketClosed' })
  assert.equal(rig.core.moveKind, 'transfer', 'the closed dial did not end the transfer')
  assert.equal(rig.core.pendingPacks.held, true, 'and it did not take the held pack with it')

  // The retry answers and the client completes the round on the target.
  rig.clock.tick(2000)
  landOnTarget(rig)
  assert.equal(rig.core.metrics.reconfigurationsCompleted, 1)
  assert.equal(rig.core.pendingPacks.held, true, 'the pack is still there for the next client (#98)')
})

// #1095, the other half: the new session does push a pack of its own. The holder replaces by
// uuid, so a server that repeats itself is not doubled, and the landing client still sees one
// copy of it.
test('#1095 a session that repeats the held pack replaces it by uuid, and the client sees one', async () => {
  const rig = makeCore({ config: { transfer: { keepConnection: false } } })
  warmACore(rig)
  rig.backendLeg.deliver(PACK)

  await followATransfer(rig, MOVED_TO)
  // The moved-to server pushes the same pack: a different connection, the same uuid.
  rig.backendLeg.deliver({ ...PACK, buffer: Buffer.from('pack:c1ee6e3e:again') })
  assert.equal(rig.core.pendingPacks.size, 1, 'replaced by uuid, not doubled')
  assert.deepEqual(rig.core.pendingPacks.peek().map(entry => entry.uuid), [PACK.data.uuid])

  attach(rig)
  const offered = rig.frontLeg.frames().filter(frame => frame.name === 'add_resource_pack')
  assert.equal(offered.length, 1, 'one copy reaches the client')
  assert.equal(offered[0].buffer.toString(), 'pack:c1ee6e3e:again', 'the copy the latest session sent')
})

// #98, kept by #1095: the client is restored onto the state of the server the transfer left,
// and a pack the dead target pushed is not that server's. A transfer keeps a server's own idea
// of the pack honest; a restore does not, so `failTransfer` drops the holder and the restored
// client is offered nothing.
test('#1095 a restore drops the pack the dead target pushed, and offers it to nobody', () => {
  const rig = makeSeamless()
  warmACore(rig)
  attach(rig)

  rig.backendLeg.deliver({ state: 'play', ...transfer() })
  rig.clock.tick(1000)
  // The target pushed a pack before it died. A play-state frame cannot be written to a
  // client in its configuration round, so it is withheld and this client never saw it.
  rig.backendLeg.deliver(PACK)
  assert.equal(rig.core.pendingPacks.held, true, 'the target\'s pack is held while the target lives')
  assert.equal(rig.frontLeg.namesOf().includes('add_resource_pack'), false,
    'a client in its configuration round did not take the play-state frame')

  // #1184: this line read `resourcePacksResent` while its message named an offer, and after #1164 an
  // offer raises `resourcePacksOffered`, so it could not fail for what it said. The counter it reads
  // is the one this path writes: `clientReconfigured` reaches `frontReconfigured`, whose
  // `completeRestoreReplay` replays the snapshot through `replaySnapshot`, and that call's
  // `resendPendingPacks('play')` is what writes a held pack to the restored client. So a survivor of
  // the abort would raise this counter, which the line above is what rules out; the frame list below
  // is the byte-level witness. The pair, where each counter can move alone, is
  // test/service/pack-counters.test.js's.
  const resentBefore = rig.core.metrics.resourcePacksResent
  const mark = rig.frontLeg.frames().length
  rig.core.abortTransfer('target_unreachable')

  assert.equal(rig.core.pendingPacks.held, false, 'the target that pushed it is gone, so the copy dies with it')
  // The client is restored onto the source server's snapshot, and that round writes it no pack:
  // the source server never pushed this one, and the holder died with the target.
  rig.frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(rig.core.metrics.resourcePacksResent, resentBefore,
    'the restore counted no resend, which is the counter this path writes')
  assert.deepEqual(rig.frontLeg.frames().slice(mark).filter(frame => frame.name === 'add_resource_pack'), [],
    'and the restored client was written no pack frame')
})

test('the kept connection is on by default and validated', () => {
  assert.equal(loadConfig().transfer.keepConnection, true)
  assert.equal(loadConfig({ transfer: { keepConnection: false } }).transfer.keepConnection, false)
  assert.throws(() => loadConfig({ transfer: { keepConnection: 'yes' } }), /keepConnection/)
})
