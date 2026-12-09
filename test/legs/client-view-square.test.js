// #1040: the view square is the client's, not the role's.
//
// A client keeps one square of chunks: the centre and radius it was last told, and it
// answers every chunk frame outside that square with "Ignoring chunk since it's not in
// the view range" and stores nothing. The driver's client is a client like any other,
// so the frames a `view_range` withhold drops were never the spectator's alone (#1014
// decided them, and answered for one role).
//
// Seam: a loopback socket through the offline front leg, attached as the body's DRIVER —
// the pickerless path, where the leg opens the channel itself before the core replays.
// The frames go out through the leg's own `write` and `writeRaw`, which is the path
// every replay takes, and the client is the protocol library's, so a frame that reaches
// it is decoded and a frame that is withheld is absent from the names it received.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import mc from 'minecraft-protocol'

import { createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'
import { replayFrames } from '../../src/core/join-synth.js'
import { createStateCache } from '../../src/core/state-cache.js'
import { chunkBoundFor } from '../../src/core/client-settings.js'
import { settleUntil } from '../support/settle.js'

const VERSION = '26.1'
const NAME = 'Probe'

const configWriter = mc.createSerializer({ state: 'configuration', isServer: true, version: VERSION })
const playWriter = mc.createSerializer({ state: 'play', isServer: true, version: VERSION })

// A body's cached configuration phase, one real frame: the client decodes what the leg
// writes, and a made-up payload lands in the gate's output as a parser error.
const ONE_CONFIG_FRAME = [{
  name: 'feature_flags',
  buffer: configWriter.createPacketBuffer({
    name: 'feature_flags',
    params: { features: ['minecraft:test'] }
  })
}]

const playFrame = (name, params) => playWriter.createPacketBuffer({ name, params })

const LIGHT = {
  skyLightMask: [],
  blockLightMask: [],
  emptySkyLightMask: [],
  emptyBlockLightMask: [],
  skyLight: [],
  blockLight: []
}

const chunkFrame = (x, z) => playFrame('map_chunk', {
  x, z, heightmaps: [], chunkData: Buffer.alloc(0), blockEntities: [], ...LIGHT
})

// One leg, one client, attached as the body's driver, and the frames the client
// received in play.
async function withDrivingClient (run) {
  const lines = []
  const clientErrors = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    getSnapshotConfig: () => ONE_CONFIG_FRAME,
    wireMode: 'off',
    log: (event, fields) => lines.push({ event, fields })
  })
  let bot = null
  try {
    const { port } = await leg.listen()
    leg.setLoginStartHandler(() => ({ allowed: true, picker: false }))
    leg.setCoreAttach(() => ({ attached: true, replayed: 0 }))
    bot = mc.createClient({
      host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
    })
    const received = []
    const states = []
    bot.on('packet', (_data, meta) => {
      if (meta.state === 'play') received.push(meta.name)
    })
    bot.on('error', error => clientErrors.push(String(error?.message ?? error)))
    bot.on('state', next => states.push(next))
    await settleUntil(
      () => leg.metrics.attaches === 1 && states.includes('play'),
      'the driver attach'
    )
    return await run({ leg, received, lines, clientErrors, bot })
  } finally {
    try { bot?.socket?.destroy() } catch { /* the client was already gone */ }
    await leg.close()
  }
}

// The two frames that tell a client which square of chunks it keeps.
function declareSquare (leg, { chunkX, chunkZ, viewDistance }) {
  leg.writeRaw(playFrame('update_view_position', { chunkX, chunkZ }), { state: 'play', name: 'update_view_position' })
  leg.writeRaw(playFrame('update_view_distance', { viewDistance }), { state: 'play', name: 'update_view_distance' })
}

test('#1040 a driver channel keeps the chunk inside its square and is not sent the one outside', async () => {
  await withDrivingClient(async ({ leg, received, clientErrors }) => {
    assert.equal(leg.channels[0]?.role, 'driver', 'the fixture attached the body\'s driver')
    declareSquare(leg, { chunkX: 0, chunkZ: 0, viewDistance: 4 })
    // One frame outside the square the client was told, one inside it. The client
    // discards the first and keeps the second, and it is the client's square that
    // decides, whichever channel the frame was aimed at.
    leg.writeRaw(playFrame('update_light', { chunkX: 9, chunkZ: 9, ...LIGHT }), { state: 'play', name: 'update_light' })
    leg.writeRaw(playFrame('update_light', { chunkX: 2, chunkZ: -3, ...LIGHT }), { state: 'play', name: 'update_light' })
    await settleUntil(() => received.filter(name => name === 'update_light').length >= 1, 'the chunk in the square')

    assert.equal(received.filter(name => name === 'update_light').length, 1,
      'only the chunk inside the square reaches the driver, so its client discards nothing')
    assert.equal(leg.metrics.clientViewWithheld, 1, 'and the frame it would have discarded is counted')
    assert.deepEqual(leg.metrics.clientWithheldByName, { update_light: 1 }, 'by the name a run can read')
    assert.deepEqual(clientErrors, [])
  })
})

test('#1040 the square a driver channel is judged by is the one it was last told', async () => {
  await withDrivingClient(async ({ leg, received, clientErrors }) => {
    // The body moves and the backend states the new square, which is what a client
    // keeps: the last statement it read, not the first.
    declareSquare(leg, { chunkX: 0, chunkZ: 0, viewDistance: 2 })
    declareSquare(leg, { chunkX: 9, chunkZ: 9, viewDistance: 2 })
    leg.writeRaw(playFrame('map_chunk', {
      x: 9, z: 9, heightmaps: [], chunkData: Buffer.alloc(0), blockEntities: [], ...LIGHT
    }), { state: 'play', name: 'map_chunk' })
    leg.writeRaw(playFrame('update_light', { chunkX: 0, chunkZ: 0, ...LIGHT }), { state: 'play', name: 'update_light' })
    await settleUntil(() => received.includes('map_chunk'), 'the chunk in the square the channel was last told')

    assert.equal(received.includes('map_chunk'), true, 'the chunk in the current square arrives')
    assert.equal(received.includes('update_light'), false, 'the chunk in the square the body left does not')
    assert.equal(leg.metrics.clientViewWithheld, 1)
    assert.deepEqual(leg.metrics.clientWithheldByName, { update_light: 1 })
    assert.deepEqual(clientErrors, [])
  })
})

test('#1040 a declaration the socket refused does not become the square', async () => {
  // The square is the one the client keeps, and a client keeps only what it read: the
  // leg records a square from a frame the socket took. This declaration is offered in a
  // state the client is not in, so the writer refuses it, and the chunk that a square of
  // radius 2 around (0, 0) would exclude must still arrive.
  await withDrivingClient(async ({ leg, received, clientErrors }) => {
    leg.writeRaw(playFrame('update_view_position', { chunkX: 0, chunkZ: 0 }),
      { state: 'configuration', name: 'update_view_position' })
    leg.writeRaw(playFrame('update_view_distance', { viewDistance: 2 }), { state: 'play', name: 'update_view_distance' })
    leg.writeRaw(playFrame('update_light', { chunkX: 40, chunkZ: -40, ...LIGHT }), { state: 'play', name: 'update_light' })
    await settleUntil(() => received.includes('update_light'), 'the chunk no refused square can exclude')

    assert.equal(leg.metrics.policyRefused + leg.metrics.stateRefused, 1, 'the fixture refused the one declaration')
    assert.equal(leg.metrics.clientViewWithheld, 0, 'a square the client never read excludes nothing')
    assert.deepEqual(clientErrors, [])
  })
})

test('#1040 a driver channel that was told no square withholds no chunk', async () => {
  await withDrivingClient(async ({ leg, received, clientErrors }) => {
    // A frame nothing can place is a frame this leg must not decide about:
    // withholding a chunk a client would have kept is a hole no later frame fills.
    leg.writeRaw(playFrame('map_chunk', {
      x: 40, z: -40, heightmaps: [], chunkData: Buffer.alloc(0), blockEntities: [], ...LIGHT
    }), { state: 'play', name: 'map_chunk' })
    await settleUntil(() => received.includes('map_chunk'), 'the chunk with no square to judge it by')

    assert.equal(leg.metrics.clientViewWithheld, 0)
    assert.deepEqual(leg.metrics.clientWithheldByName, {})
    assert.deepEqual(clientErrors, [])
  })
})

// #1132: the square a client is judged by is the one the replay stated, not the narrower one
// its newest statement describes.
//
// The leg withholds a chunk by the last square the channel was told, so the number the replay
// writes is the number every later frame is judged by. A session whose login sized the cache's
// bound for 12, holding terrain out to chunk 6, and whose newest `update_view_distance` states 4,
// is the shape #1132 is about: the terrain the replay hands over is inside the wider square.
//
// The replay is the real one, built by `replayFrames` from a real cache, and the frames go out
// through the leg's own write path, so what the client receives is the consequence of the number
// the replay stated.
test('#1132 the leg withholds by the radius the replay stated, so the terrain inside it arrives', async () => {
  await withDrivingClient(async ({ leg, received, clientErrors }) => {
    const cache = createStateCache({ maxChunks: 4 })
    cache.raiseChunkBound(chunkBoundFor(12))
    cache.push('play', 'login', Buffer.from('frame:login'), { entityId: 42, viewDistance: 12 })
    cache.push('play', 'chunk_batch_finished', Buffer.from('frame:batch'))
    cache.push('play', 'update_view_position', playFrame('update_view_position', { chunkX: 3, chunkZ: 3 }),
      { chunkX: 3, chunkZ: 3 })
    cache.push('play', 'update_view_distance', playFrame('update_view_distance', { viewDistance: 4 }),
      { viewDistance: 4 })
    cache.push('play', 'map_chunk', chunkFrame(6, 0), { x: 6, z: 0 })

    const pose = { x: 2.5, y: 64, z: 3.5, yaw: 0, pitch: 0 } // chunk (0, 0)
    const declared = new Set(['update_view_position', 'update_view_distance', 'map_chunk'])
    for (const frame of replayFrames(cache.snapshot(), { pose }).filter(entry => declared.has(entry.name))) {
      leg.writeRaw(frame.buffer, { state: 'play', name: frame.name })
    }
    await settleUntil(() => received.includes('map_chunk'), 'the terrain inside the square the replay stated')

    assert.equal(received.filter(name => name === 'map_chunk').length, 1,
      'the chunk six away is inside the ring the session was warmed in, so the driver keeps it')

    // The other side of the same number: a live chunk outside the square the replay stated
    // is still withheld, so the rule has a boundary and not only a direction.
    leg.writeRaw(chunkFrame(13, 0), { state: 'play', name: 'map_chunk' })
    await settleUntil(() => leg.metrics.clientViewWithheld === 1, 'the chunk outside the declared square')

    assert.equal(received.filter(name => name === 'map_chunk').length, 1, 'and the one outside it does not arrive')
    assert.deepEqual(leg.metrics.clientWithheldByName, { map_chunk: 1 })
    assert.deepEqual(clientErrors, [])
  })
})

// #1127: the square is on the channel record, so a run can read which square a client
// holds. Before this, `viewSquares` was private to the leg and `clientViewWithheld` was a
// count with nothing beside it: a client stuck on "Loading terrain" could not be asked
// what square it had been told.
//
// The refused declaration is the case that has to be visible rather than assumed: a
// socket that took no statement leaves no square, and that silence is #1040's third
// argument. A record that wrote the square this leg computed rather than the one the
// client read would hide exactly the client that is stuck.
test('#1127 a channel record carries the square its client was told, and no part it refused', async () => {
  await withDrivingClient(async ({ leg, received, clientErrors }) => {
    assert.deepEqual(leg.channels[0].view, { x: null, z: null, radius: null },
      'a channel that has just landed was told no square, and its record says so')

    // A declaration offered in a state the client does not read it in: the writer refuses
    // it, so nothing reached the client and the record must not claim a centre.
    const refused = leg.writeRaw(playFrame('update_view_position', { chunkX: 0, chunkZ: 0 }),
      { state: 'configuration', name: 'update_view_position' })
    assert.equal(refused, false, 'the fixture refused the one declaration')
    assert.deepEqual(leg.channels[0].view, { x: null, z: null, radius: null },
      'a declaration the socket refused is no square at all, and the record shows the absence')

    // The radius does reach the client. The square is then half told, which is its own
    // state and not a square with a guessed centre.
    const told = leg.writeRaw(playFrame('update_view_distance', { viewDistance: 4 }),
      { state: 'play', name: 'update_view_distance' })
    assert.equal(told, true, 'the client read the radius')
    assert.deepEqual(leg.channels[0].view, { x: null, z: null, radius: 4 },
      'the part the client read is on the record, and the part it did not stays absent')

    // The centre completes it, and the record is the square the leg judges the next chunk
    // by: one home for the fact, so the two cannot disagree.
    leg.writeRaw(playFrame('update_view_position', { chunkX: 3, chunkZ: -7 }),
      { state: 'play', name: 'update_view_position' })
    assert.deepEqual(leg.channels[0].view, { x: 3, z: -7, radius: 4 })
    assert.equal(leg.metrics.clientViewWithheld, 0, 'and nothing was withheld by a square nobody was told')
    assert.deepEqual(clientErrors, [])
  })
})
