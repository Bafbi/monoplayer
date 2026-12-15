// #1244: every clientbound write answers one outcome per selected channel.
//
// Seam: a loopback socket through the offline front leg, attached as the body's driver,
// so the channel record, the view square and the reconfiguration queue are the real leg's.
// The four outcomes go through the same attached channel: one written play frame, one
// withheld chunk, one refused state mismatch and one configuration frame queued during a
// round opening. The second case overflows the queue and disposes the connection, proving
// each queued attempt settles exactly once. The third gives three channels one throwing
// writer: every channel still gets a receipt, and the throwing one keeps its channel and
// error.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import mc from 'minecraft-protocol'

import { createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'
import { settleUntil } from '../support/settle.js'

const VERSION = '26.1'
const NAME = 'Probe'
const WATCHERS = ['WatchOne', 'WatchTwo']

const configWriter = mc.createSerializer({ state: 'configuration', isServer: true, version: VERSION })
const playWriter = mc.createSerializer({ state: 'play', isServer: true, version: VERSION })

const ONE_CONFIG_FRAME = [{
  name: 'feature_flags',
  buffer: configWriter.createPacketBuffer({
    name: 'feature_flags',
    params: { features: ['minecraft:test'] }
  })
}]
const FEATURE_FLAGS = ONE_CONFIG_FRAME[0].buffer

const playFrame = (name, params) => playWriter.createPacketBuffer({ name, params })

const LIGHT = {
  skyLightMask: [],
  blockLightMask: [],
  emptySkyLightMask: [],
  emptyBlockLightMask: [],
  skyLight: [],
  blockLight: []
}

async function withDrivingClient (run) {
  const lines = []
  const clientErrors = []
  const journaled = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    getSnapshotConfig: () => ONE_CONFIG_FRAME,
    wireMode: 'off',
    log: (event, fields) => lines.push({ event, fields }),
    journal: { frame: record => journaled.push(record) }
  })
  let bot = null
  try {
    const { port } = await leg.listen()
    leg.setLoginStartHandler(() => ({ allowed: true, picker: false }))
    leg.setCoreAttach(() => ({ attached: true, replayed: 0 }))
    bot = mc.createClient({
      host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
    })
    const states = []
    bot.on('error', error => clientErrors.push(String(error?.message ?? error)))
    bot.on('state', next => states.push(next))
    await settleUntil(
      () => leg.metrics.attaches === 1 && states.includes('play'),
      'the driver attach'
    )
    return await run({ leg, bot, lines, clientErrors, journaled })
  } finally {
    try { bot?.socket?.destroy() } catch { /* the client was already gone */ }
    await leg.close()
  }
}

test('#1244 one attached channel answers written, withheld, refused and queued outcomes', async () => {
  await withDrivingClient(async ({ leg }) => {
    const channel = leg.channels[0].id
    const deliveredBefore = leg.channels[0].delivered.frames

    // Written: a play frame the socket takes advances the channel record.
    const written = leg.writeRaw(
      playFrame('keep_alive', { keepAliveId: 1n }),
      { state: 'play', name: 'keep_alive' },
      { outcomes: true }
    )
    assert.deepEqual(written, [{ channel, outcome: 'written', reason: null }])
    assert.equal(leg.channels[0].delivered.frames, deliveredBefore + 1)

    // Declare the client's square so the next chunk falls outside it.
    leg.writeRaw(playFrame('update_view_position', { chunkX: 0, chunkZ: 0 }),
      { state: 'play', name: 'update_view_position' })
    leg.writeRaw(playFrame('update_view_distance', { viewDistance: 4 }),
      { state: 'play', name: 'update_view_distance' })
    const beforeWithhold = leg.channels[0].delivered.frames

    // Withheld: outside the square the client was told, and the record does not move.
    const withheld = leg.writeRaw(
      playFrame('update_light', { chunkX: 9, chunkZ: 9, ...LIGHT }),
      { state: 'play', name: 'update_light' },
      { outcomes: true }
    )
    assert.deepEqual(withheld, [{ channel, outcome: 'withheld', reason: 'view_range' }])
    assert.equal(leg.channels[0].delivered.frames, beforeWithhold)

    // Refused: a configuration frame offered while the client is still in play.
    const refused = leg.writeRaw(
      configWriter.createPacketBuffer({ name: 'reset_chat', params: {} }),
      { state: 'configuration', name: 'reset_chat' },
      { outcomes: true }
    )
    assert.deepEqual(refused, [{ channel, outcome: 'refused', reason: 'state_mismatch' }])
    assert.equal(leg.channels[0].delivered.frames, beforeWithhold)

    // A named channel with no socket still gets its own refused outcome.
    const missing = leg.writeRaw(
      playFrame('keep_alive', { keepAliveId: 2n }),
      { state: 'play', name: 'keep_alive' },
      { channel: 'missing-channel', outcomes: true }
    )
    assert.deepEqual(missing, [{ channel: 'missing-channel', outcome: 'refused', reason: 'no_channel' }])

    // Queued: a configuration frame offered while the round waits for its acknowledgment.
    assert.equal(leg.startReconfiguration({ reason: 'test' }).started, true)
    const queued = leg.writeRaw(
      FEATURE_FLAGS,
      { state: 'configuration', name: 'feature_flags' },
      { outcomes: true }
    )
    assert.deepEqual(queued, [{ channel, outcome: 'queued', reason: null }])
    assert.equal(leg.channels[0].delivered.frames, beforeWithhold,
      'a queued outcome does not advance the channel record')
    assert.equal(leg.metrics.reconfigurationFramesQueued, 1)
    assert.equal(leg.metrics.reconfigurationFramesFlushed, 0)

    await settleUntil(() => queued[0].outcome === 'written', 'the queued frame to settle written')
    assert.deepEqual(queued, [{ channel, outcome: 'written', reason: null }])
    assert.equal(leg.channels[0].delivered.frames, beforeWithhold + 1,
      'the settled write advances the channel record once')
    assert.equal(leg.metrics.reconfigurationFramesQueued, 1)
    assert.equal(leg.metrics.reconfigurationFramesFlushed, 1)
    assert.equal(leg.metrics.reconfigurationFramesDropped, 0)
  })
})

test('#1244 the legacy boolean answer counts only a written outcome', async () => {
  await withDrivingClient(async ({ leg, journaled }) => {
    const journalBefore = journaled.length
    assert.equal(leg.startReconfiguration({ reason: 'test' }).started, true)
    const queued = leg.writeRaw(
      FEATURE_FLAGS,
      { state: 'configuration', name: 'feature_flags' },
      { path: 'replay', outcomes: true }
    )
    assert.deepEqual(queued, [{ channel: leg.channels[0].id, outcome: 'queued', reason: null }])
    assert.equal(leg.writeRaw(FEATURE_FLAGS, { state: 'configuration', name: 'feature_flags' }), false,
      'a queued frame is not written, so the boolean answer is false')
    assert.equal(leg.metrics.reconfigurationFramesQueued, 2)
    await settleUntil(() => queued[0].outcome === 'written', 'the queued replay to flush')
    const replayJournal = journaled.slice(journalBefore)
      .filter(record => record.name === 'feature_flags' && record.path === 'replay')
    assert.equal(replayJournal.length, 1, 'the flushed queued frame keeps its delivery path')
  })
})

test('#1244 one throwing writer keeps its channel and error and every other channel its receipt', async () => {
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [NAME, ...WATCHERS].map(offlineUuid),
    configurationBaseline: { version: VERSION, replayFrames: ONE_CONFIG_FRAME },
    pickerServers: () => ({ source: 'allowed', reason: null, rows: [{ name: 'sky:25565' }] }),
    getSnapshotConfig: () => ONE_CONFIG_FRAME,
    wireMode: 'off',
    log: () => {}
  })
  const bots = []
  try {
    const { port } = await leg.listen()
    leg.setLoginStartHandler(({ name }) => ({ allowed: true, picker: name !== NAME }))
    leg.setCoreAttach(() => ({ attached: true, replayed: 0 }))
    leg.setSpectateBody(() => ({ watching: true, body: null }))
    leg.setSpectatorAttach(() => ({ watching: true, frames: 0, replayed: 0 }))

    const driver = mc.createClient({
      host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
    })
    bots.push(driver)
    const driverStates = []
    driver.on('state', state => driverStates.push(state))
    await settleUntil(() => leg.metrics.attaches === 1 && driverStates.includes('play'), 'the driver attach')

    for (const username of WATCHERS) {
      const watcher = mc.createClient({
        host: '127.0.0.1', port, username, version: VERSION, auth: 'offline', keepAlive: false
      })
      bots.push(watcher)
      const states = []
      let dialogs = 0
      watcher.on('show_dialog', () => { dialogs++ })
      watcher.on('state', state => states.push(state))
      await settleUntil(() => dialogs > 0, 'the picker dialog for ' + username)
      const joinsBefore = leg.metrics.spectatorJoins
      const landed = leg.spectate({ username, body: null, server: 'sky:25565' })
      assert.equal(landed.watching, true, 'the spectator lands: ' + String(landed.reason))
      await settleUntil(
        () => states.includes('play') && leg.metrics.spectatorJoins === joinsBefore + 1,
        'the spectator ' + username
      )
    }
    assert.equal(leg.channels.length, 3, 'the driver and two spectators hold three channels')
    const driverChannel = leg.channels.find(channel => channel.role === 'driver')
    const spectatorChannels = leg.channels.filter(channel => channel.role === 'spectator')
    assert.notEqual(driverChannel, undefined)
    assert.equal(spectatorChannels.length, 2)

    const driverClient = leg.driver
    assert.equal(typeof driverClient.writeRaw, 'function')
    driverClient.writeRaw = () => { throw new Error('writer exploded') }

    const outcomes = leg.writeRaw(
      playFrame('keep_alive', { keepAliveId: 9n }),
      { state: 'play', name: 'keep_alive' },
      { outcomes: true }
    )
    assert.equal(outcomes.length, 3, 'every selected channel answered a receipt')
    assert.deepEqual(outcomes[0], {
      channel: driverChannel.id,
      outcome: 'refused',
      reason: 'write_threw',
      error: 'writer exploded'
    })
    assert.deepEqual(
      outcomes.slice(1).map(outcome => ({
        channel: outcome.channel,
        outcome: outcome.outcome,
        reason: outcome.reason
      })),
      spectatorChannels
        .map(channel => channel.id)
        .map(channel => ({ channel, outcome: 'written', reason: null })),
      'the two channels after the throw still got their written receipts'
    )
  } finally {
    for (const bot of bots) {
      try { bot.socket?.destroy() } catch { /* the client was already gone */ }
    }
    await leg.close()
  }
})

test('#1244 every queued attempt settles once on overflow and on disposal', async () => {
  await withDrivingClient(async ({ leg }) => {
    assert.equal(leg.startReconfiguration({ reason: 'test' }).started, true)
    const receipts = []
    let overflow = null
    for (let i = 0; i < 5000 && overflow === null; i++) {
      const [outcome] = leg.writeRaw(
        FEATURE_FLAGS,
        { state: 'configuration', name: 'feature_flags' },
        { outcomes: true }
      )
      receipts.push(outcome)
      if (outcome.outcome === 'refused') overflow = outcome
    }
    assert.notEqual(overflow, null, 'the queue overflowed')
    assert.equal(overflow.reason, 'queue_overflow')
    assert.equal(leg.metrics.reconfigurationFramesQueued, receipts.length)
    assert.equal(leg.metrics.reconfigurationFramesDropped, 1,
      'the overflowed attempt settled once as dropped')
    assert.equal(leg.metrics.reconfigurationFramesFlushed, 0)

    leg.end('dispose_probe')
    await settleUntil(() => leg.clientCount === 0, 'the disposed connection')
    const disposed = receipts.filter(outcome => outcome !== overflow)
    assert.ok(disposed.length > 0, 'the queue held attempts to dispose')
    for (const outcome of disposed) {
      assert.deepEqual({ outcome: outcome.outcome, reason: outcome.reason },
        { outcome: 'refused', reason: 'disposed' })
    }
    assert.equal(leg.metrics.reconfigurationFramesDropped, receipts.length,
      'every queued attempt settled once, the overflow and each disposal included')
    assert.equal(leg.metrics.reconfigurationFramesFlushed, 0)
    assert.equal(leg.metrics.reconfigurationFramesQueued, receipts.length)
    assert.deepEqual(
      leg.writeRaw(FEATURE_FLAGS, { state: 'configuration', name: 'feature_flags' }, { outcomes: true }),
      [],
      'a write with no selected channel answers no outcome rather than an invented refusal'
    )
  })
})
