// #1014: what a spectator may be shown, at the socket that receives it.
//
// The body's stream is broadcast to its driver and every spectator, and one
// replay is written to a spectator's own channel. Three kinds of frame must not
// land on a client that can act on none of them: the body's own game mode and
// abilities (withheld since #259), a screen the body opened (the body's
// inventory, a sign editor, a book, a dialog), and a chunk outside the view
// square the client was told to keep.
//
// Seam: a loopback socket through the offline front leg, landing with the leg's
// own \`spectate()\` call — the call the picker's Spectate verb makes — and then
// writing the body's frames through the leg's own \`write\` and \`writeRaw\`. The
// client is the protocol library's, so a frame that reaches it is decoded and a
// frame that is withheld is absent from the names it received. Neither half can
// be seen without the socket: the decision is per channel, and a channel needs a
// connection.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import mc from 'minecraft-protocol'

import { createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'

const VERSION = '26.1'
const NAME = 'Probe'
const BODY = 'sky'

const configWriter = mc.createSerializer({ state: 'configuration', isServer: true, version: VERSION })
const playWriter = mc.createSerializer({ state: 'play', isServer: true, version: VERSION })

// A body's cached configuration phase, one real frame: the client decodes what
// the leg writes, and a made-up payload lands in the gate's output as a parser
// error.
const ONE_CONFIG_FRAME = [{
  name: 'feature_flags',
  buffer: configWriter.createPacketBuffer({
    name: 'feature_flags',
    params: { features: ['minecraft:test'] }
  })
}]

// One real play frame, encoded the way the cache holds a backend frame: the
// packet id, then the body.
const playFrame = (name, params) => playWriter.createPacketBuffer({ name, params })

const LIGHT = {
  skyLightMask: [],
  blockLightMask: [],
  emptySkyLightMask: [],
  emptyBlockLightMask: [],
  skyLight: [],
  blockLight: []
}

async function settleUntil (read, label, timeoutMs = 10_000) {
  const started = Date.now()
  while (!read()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for ' + label)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

// One leg, one client, landed in a body as its spectator, and the frames the
// client received in play. The attach answer says yes, so the landing survives
// the client reaching play: a leg with no core ends every spectator at that
// point (#435).
async function withWatchingClient (run) {
  const lines = []
  const clientErrors = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    configurationBaseline: { version: VERSION, replayFrames: ONE_CONFIG_FRAME },
    pickerServers: () => ({ source: 'allowed', reason: null, rows: [{ name: 'sky:25565' }] }),
    getSnapshotConfig: () => ONE_CONFIG_FRAME,
    wireMode: 'off',
    log: (event, fields) => lines.push({ event, fields })
  })
  let bot = null
  try {
    const { port } = await leg.listen()
    leg.setLoginStartHandler(() => ({ allowed: true, picker: true }))
    leg.setSpectateBody(({ server }) => ({ watching: true, body: server }))
    leg.setSpectatorAttach(() => ({ watching: true, frames: 0, replayed: 0 }))
    bot = mc.createClient({
      host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
    })
    const received = []
    const configuration = []
    bot.on('packet', (_data, meta) => {
      if (meta.state === 'play') received.push(meta.name)
      else if (meta.state === 'configuration') configuration.push(meta.name)
    })
    bot.on('error', error => clientErrors.push(String(error?.message ?? error)))
    const states = []
    bot.on('state', next => states.push(next))
    // The picker's own dialog is the last frame of the phase the baseline opened, so
    // a Spectate after it is a landing whose configuration frames the interceptor
    // still takes. Before it, the landing races the baseline's own flush.
    await settleUntil(
      () => leg.metrics.allowed === 1 && states.includes('configuration') && configuration.includes('show_dialog'),
      "the login the leg admitted in the client's configuration phase"
    )
    const landed = leg.spectate({ username: NAME, body: BODY, server: BODY })
    assert.equal(landed.watching, true, 'the fixture spectator lands: ' + String(landed.reason))
    // The client's own play state, so a play frame it is sent is one it can read.
    await settleUntil(() => states.includes('play') && leg.metrics.spectatorJoins === 1, 'the spectate landing')
    return await run({ leg, received, lines, clientErrors, bot })
  } finally {
    try { bot?.socket?.destroy() } catch { /* the client was already gone */ }
    await leg.close()
  }
}

// A frame the client is owed arrives before the assertion returns: one socket
// keeps its order, so a control frame that arrived proves every earlier frame
// would have arrived too.
async function settleOnReceived (received, name) {
  await settleUntil(() => received.includes(name), 'the control frame ' + name)
}

test('#1014 a screen the body opens is withheld from a spectator, and counted', async () => {
  await withWatchingClient(async ({ leg, received, clientErrors }) => {
    // The body opens a book and then a container screen: both are the body's own
    // screens, and a spectator's click cannot close either (#269 drops its frames).
    leg.writeRaw(playFrame('open_book', { hand: 0 }), { state: 'play', name: 'open_book' })
    leg.write('open_book', { hand: 1 })
    // A screen the body closes is not the spectator's to close: a close_window
    // reaching it shuts a screen the player opened for themselves.
    leg.writeRaw(playFrame('close_window', { windowId: 0 }), { state: 'play', name: 'close_window' })
    // The control: an ordinary body frame still reaches the spectator, in order
    // after the two above.
    const control = playFrame('block_change', { location: { x: 1, y: 2, z: 3 }, blockId: 1 })
    leg.writeRaw(control, { state: 'play', name: 'block_change' })
    await settleOnReceived(received, 'block_change')

    assert.equal(received.includes('open_book'), false, 'the body\'s book screen is not handed to a spectator')
    assert.equal(received.includes('close_window'), false, 'nor the frame that would close the spectator\'s own screen')
    // Every withheld frame is counted, and the names are readable: the run that
    // filed #1014 had no number to read at all.
    assert.equal(leg.metrics.spectatorScreenWithheld, 3)
    assert.deepEqual(leg.metrics.spectatorWithheldByName, { open_book: 2, close_window: 1 })
    assert.deepEqual(clientErrors, [])
  })
})

test('#1014 a chunk outside the view square the client was told is withheld, and counted', async () => {
  await withWatchingClient(async ({ leg, received, clientErrors }) => {
    // The two frames that tell the client which square of chunks it keeps. On a
    // real lane the body's own stream carries them, and the client keeps this
    // one square: its own client information reaches nobody (#269).
    leg.writeRaw(playFrame('update_view_position', { chunkX: 0, chunkZ: 0 }), { state: 'play', name: 'update_view_position' })
    leg.writeRaw(playFrame('update_view_distance', { viewDistance: 4 }), { state: 'play', name: 'update_view_distance' })
    // The ring holds chunks from the square the body stood in and from this one,
    // and a client keeps only the square it holds: it answers every other frame
    // with "Ignoring chunk since it's not in the view range".
    leg.writeRaw(playFrame('update_light', { chunkX: 9, chunkZ: 9, ...LIGHT }), { state: 'play', name: 'update_light' })
    leg.writeRaw(playFrame('update_light', { chunkX: 2, chunkZ: -3, ...LIGHT }), { state: 'play', name: 'update_light' })
    await settleUntil(() => received.filter(name => name === 'update_light').length >= 1, 'the chunk in the square')

    assert.equal(received.filter(name => name === 'update_light').length, 1, 'only the chunk inside the square is sent')
    assert.equal(leg.metrics.spectatorViewWithheld, 1)
    assert.deepEqual(leg.metrics.spectatorWithheldByName, { update_light: 1 })
    assert.deepEqual(clientErrors, [])
  })
})

test('#1014 a screen written to one channel is withheld, and the mode frames the core writes are not', async () => {
  await withWatchingClient(async ({ leg, received, clientErrors }) => {
    // A replay, and the core's own word to a spectator, both name one channel: that is
    // the path the landing and the replay use, and it is the path a spectator's screen
    // reaches it on. The mode frames take the other rule: the core writes the spectator
    // mode on this channel after the replay, so a single-channel write passes.
    const channel = leg.channels[0]?.id
    assert.equal(typeof channel, 'string', 'the landed spectator holds a channel')

    leg.writeRaw(playFrame('open_book', { hand: 0 }), { state: 'play', name: 'open_book' }, { channel })
    leg.write('game_state_change', { reason: 'game_mode', gameMode: 'spectator' }, { channel })
    const control = playFrame('block_change', { location: { x: 4, y: 5, z: 6 }, blockId: 1 })
    leg.writeRaw(control, { state: 'play', name: 'block_change' }, { channel })
    await settleOnReceived(received, 'block_change')

    assert.equal(received.includes('open_book'), false, 'the replay\'s screen is not handed to the channel it names')
    assert.equal(received.includes('game_state_change'), true, 'the core\'s own word on one channel still lands')
    assert.equal(leg.metrics.spectatorScreenWithheld, 1)
    assert.equal(leg.metrics.spectatorModeWithheld, 0, 'a single-channel mode frame is not a withhold')
    assert.deepEqual(clientErrors, [])
  })
})

test('#1014 a chunk written to one channel is judged by that channel\'s square too', async () => {
  await withWatchingClient(async ({ leg, received, clientErrors }) => {
    const channel = leg.channels[0]?.id
    leg.writeRaw(playFrame('update_view_position', { chunkX: 5, chunkZ: 5 }), { state: 'play', name: 'update_view_position' }, { channel })
    // The radius the client keeps, from the frame that states it. Both writes name one
    // channel, which is how a replay states its square.
    leg.writeRaw(playFrame('update_view_distance', { viewDistance: 2 }), { state: 'play', name: 'update_view_distance' }, { channel })
    leg.writeRaw(playFrame('map_chunk', {
      x: 20, z: 20, heightmaps: [], chunkData: Buffer.alloc(0), blockEntities: [], ...LIGHT
    }), { state: 'play', name: 'map_chunk' }, { channel })
    leg.writeRaw(playFrame('update_light', { chunkX: 6, chunkZ: 4, ...LIGHT }), { state: 'play', name: 'update_light' }, { channel })
    await settleUntil(() => received.includes('update_light'), 'the chunk inside the square')

    assert.equal(received.includes('map_chunk'), false, 'a map_chunk far outside the square is withheld')
    assert.equal(leg.metrics.spectatorViewWithheld, 1)
    assert.deepEqual(leg.metrics.spectatorWithheldByName, { map_chunk: 1 })
    assert.deepEqual(clientErrors, [])
  })
})

test('#1014 a spectator\'s own confirmation is counted by name, so a run can see it', async () => {
  await withWatchingClient(async ({ leg, bot, clientErrors }) => {
    // The body's teleport lands on the spectator with a fresh proxy-owned id, and
    // the client answers it. The answer reaches no backend (#269), and until now
    // it was one number among every other dropped frame: the run that filed this
    // could not say whether the confirmation was among them.
    leg.write('position', { teleportId: 7, x: 0, y: 64, z: 0, yaw: 0, pitch: 0, dx: 0, dy: 0, dz: 0, flags: 0 })
    bot.write('teleport_confirm', { teleportId: 7 })
    bot.write('move_player', { x: 0, y: 64, z: 0, onGround: true, yaw: 0, pitch: 0 })
    await settleUntil(
      () => (leg.metrics.spectatorDroppedByName?.teleport_confirm ?? 0) >= 1,
      "the spectator's confirmation, counted where it was dropped"
    )

    assert.equal(leg.metrics.spectatorDroppedByName.teleport_confirm, 1)
    assert.equal(leg.metrics.spectatorFramesDropped >= 2, true, 'and the total is still the count it was')
    assert.deepEqual(clientErrors, [])
  })
})
