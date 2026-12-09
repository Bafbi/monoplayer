// #1143: the frames the proxy wrote to a client.
//
// The journal recorded what the backend sent (dir 's2c') and what a client sent
// (dir 'c2s'). Nothing recorded a frame the front leg wrote to a client: not the
// live relay, not the replay from the cache, not a frame the proxy invented, and
// not a frame the leg withheld. So the two readings a stuck screen turns on — was
// the client handed this frame, and did the leg drop it — were arguments from the
// source rather than a record.
//
// Seam: a loopback socket through the offline front leg, landed as a spectator by
// the leg's own `spectate()` call, writing the body's frames through the leg's own
// `write` and `writeRaw` — the harness of test/legs/spectator-frames.test.js, with a
// real journal directory beside it. The journal is the artifact under test, so the
// assertion reads the file the writer wrote rather than a counter the writer kept.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import mc from 'minecraft-protocol'

import { createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'
import { createJournal, readJournal } from '../../src/observability/journal.js'
import { settleUntil } from '../support/settle.js'
import { tempRoot } from '../support/temp.js'

const VERSION = '26.1'
const NAME = 'Probe'
const BODY = 'sky'
const ACCOUNT = 'probe'

const configWriter = mc.createSerializer({ state: 'configuration', isServer: true, version: VERSION })
const playWriter = mc.createSerializer({ state: 'play', isServer: true, version: VERSION })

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

// Every frame record the journal holds, in the order it wrote them.
async function records (dir) {
  const found = []
  for await (const entry of readJournal(dir)) {
    const record = entry.record
    if (typeof record.dir === 'string' && typeof record.name === 'string') found.push(record)
  }
  return found
}

// One journaled leg, one client, landed in a body as its spectator.
async function withJournaledWatcher (run) {
  const dir = tempRoot('monoplayer-journal-writes-')
  const journal = createJournal({ dir, account: ACCOUNT })
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    configurationBaseline: { version: VERSION, replayFrames: ONE_CONFIG_FRAME },
    pickerServers: () => ({ source: 'allowed', reason: null, rows: [{ name: 'sky:25565' }] }),
    getSnapshotConfig: () => ONE_CONFIG_FRAME,
    wireMode: 'off',
    log: () => {},
    journal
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
    bot.on('error', () => {})
    const states = []
    bot.on('state', next => states.push(next))
    // The picker's dialog is the last frame of the phase the baseline opened, so a
    // Spectate after it lands on a client whose configuration the interceptor still holds.
    await settleUntil(
      () => leg.metrics.allowed === 1 && states.includes('configuration') && configuration.includes('show_dialog'),
      "the login the leg admitted in the client's configuration phase"
    )
    const landed = leg.spectate({ username: NAME, body: BODY, server: BODY })
    assert.equal(landed.watching, true, 'the fixture spectator lands: ' + String(landed.reason))
    await settleUntil(() => states.includes('play') && leg.metrics.spectatorJoins === 1, 'the spectate landing')
    return await run({ leg, dir, journal, received })
  } finally {
    try { bot?.socket?.destroy() } catch { /* the client was already gone */ }
    await leg.close()
    journal.close()
  }
}

// #1143: the case the ticket names — a spectator on a warm body whose replay withholds one
// chunk — driven at the seam the replay writes through.
//
// `spectateView` builds the body's play state and writes every frame through
// `frontLeg.writeRaw(buffer, { state: 'play', name, replay: true }, { channel })`
// (src/service/monoplayer.js, `writeSynthFrame`). That meta and that addressing bag are what
// this case passes, on a channel a real landed connection holds, so the record is the one a
// landing writes. The landing end to end needs a core, a claim and a warm body; that is the
// loopback's spectator assertions, which run with no journal.
test('#1143 the replay a landing writes shows the chunk it withheld, by name', async () => {
  await withJournaledWatcher(async ({ leg, dir, received }) => {
    const channel = leg.channels[0]?.id
    assert.equal(typeof channel, 'string', 'the landed spectator holds a channel')

    // The square this client keeps, and one chunk outside it. Both write to one channel in
    // the replay's own meta, which is how a landing states the client's square and then hands
    // over the body's cached terrain.
    leg.writeRaw(playFrame('update_view_position', { chunkX: 5, chunkZ: 5 }),
      { state: 'play', name: 'update_view_position', replay: true }, { channel })
    leg.writeRaw(playFrame('update_view_distance', { viewDistance: 2 }),
      { state: 'play', name: 'update_view_distance', replay: true }, { channel })
    leg.writeRaw(playFrame('map_chunk', {
      x: 20, z: 20, heightmaps: [], chunkData: Buffer.alloc(0), blockEntities: [], ...LIGHT
    }), { state: 'play', name: 'map_chunk', replay: true }, { channel })
    // The control: an ordinary body frame on the same channel, which the client takes.
    leg.writeRaw(playFrame('block_change', { location: { x: 1, y: 2, z: 3 }, blockId: 1 }),
      { state: 'play', name: 'block_change' }, { channel })
    await settleUntil(() => received.includes('block_change'), 'the control frame')

    assert.equal(received.includes('map_chunk'), false, 'the chunk outside the square never reached the client')

    const written = await records(dir)
    const withheld = written.find(record => record.withheld !== undefined)
    // The withhold is the fact no other artifact holds: a counter says a frame was
    // dropped, and only this record says which frame, to which channel, and by which
    // square it fell outside (#1040, #1127).
    assert.notEqual(withheld, undefined,
      'the journal holds a record for the frame the leg withheld, and it holds none: ' +
        JSON.stringify(written.map(record => record.name)))
    assert.equal(withheld.dir, 'f2c', 'the record is the front leg writing into a channel')
    assert.equal(withheld.name, 'map_chunk', 'the frame it dropped, by name')
    assert.equal(withheld.withheld, 'view_range', 'and the reason the leg dropped it')
    assert.equal(withheld.channel, channel, 'on the channel that did not receive it')
    assert.equal(withheld.body, BODY, 'on the body that channel watches')
    assert.equal('b64' in withheld, false, 'a body that was never sent is not recorded')

    // A withheld frame names no path, whichever path offered it: the withhold is the fact.
    assert.equal('path' in withheld, false)

    const delivered = written.find(record => record.name === 'block_change')
    assert.notEqual(delivered, undefined, 'and the frame the client took is a record too')
    assert.equal(delivered.dir, 'f2c')
    assert.equal(delivered.channel, channel)
    assert.equal(delivered.path, 'relay', 'a body frame the backend sent and this leg relayed')
    assert.equal('withheld' in delivered, false, 'a frame that went out is not a withhold')
  })
})

test('#1143 the record says which path wrote the frame, and a channel it does not know it writes null', async () => {
  await withJournaledWatcher(async ({ leg, dir, received }) => {
    const channel = leg.channels[0]?.id
    // Three paths to one channel: the leg's own packet object (synth), a replay of
    // cached bytes (replay), and a frame the backend sent (relay).
    leg.write('game_state_change', { reason: 'game_mode', gameMode: 'spectator' }, { channel })
    leg.writeRaw(playFrame('block_change', { location: { x: 2, y: 3, z: 4 }, blockId: 1 }),
      { state: 'play', name: 'block_change', replay: true }, { channel })
    leg.writeRaw(playFrame('block_change', { location: { x: 5, y: 6, z: 7 }, blockId: 1 }),
      { state: 'play', name: 'block_change' }, { channel })
    await settleUntil(() => received.filter(name => name === 'block_change').length >= 2, 'both block changes')

    const written = await records(dir)

    const synth = written.find(record => record.name === 'game_state_change')
    assert.equal(synth?.path, 'synth', 'a packet object the proxy invented')
    const replayed = written.filter(record => record.name === 'block_change' && record.path === 'replay')
    assert.equal(replayed.length, 1, 'the cached bytes the proxy wrote are a replay')
    assert.equal(typeof replayed[0].b64, 'string', 'a replay carries its body: no backend record holds those bytes')
    const relayed = written.filter(record => record.name === 'block_change' && record.path === 'relay')
    assert.equal(relayed.length, 1, 'and the backend frame the proxy relayed is a relay')
    assert.equal('b64' in relayed[0], false, 'a relay carries its length alone, because the s2c record holds the body')

    // The leg's own write before this client held a channel: the picker's dialog, on a
    // connection that has claimed nothing, so the record is the leg's and not a fixture's.
    // A key left out would make "no channel" and "a record from before channels" one question
    // (#1127's rule for an absent square).
    const unknown = written.find(record => record.name === 'show_dialog' && record.dir === 'f2c')
    assert.notEqual(unknown, undefined, 'the dialog the leg wrote before any channel is a record')
    assert.equal('channel' in unknown, true, 'a channel the leg does not know is written as null, not left out')
    assert.equal(unknown.channel, null)
    assert.equal(unknown.path, 'synth', 'the picker serves that recording, so no backend sent it')
    assert.equal(unknown.state, 'configuration')
  })
})
