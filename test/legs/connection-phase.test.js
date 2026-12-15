// #1245: one phase record per front connection, exercised through the real
// offline front leg's public surface. The leg reports every phase change and
// closes once across competing close paths. A queued write settles once when the
// round is disposed. A late dial result from the closed generation is refused.
//
// Seam: a real protocol client at a listening offline leg, the same rig
// test/legs/clients-map.test.js and test/legs/write-outcomes.test.js drive.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import mc from 'minecraft-protocol'

import { createConfigPathInterceptor, createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { readConfigurationBaseline } from '../../src/legs/configuration-baseline.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'
import { buildCustomClickAction } from '../../src/core/dialog-codec.js'
import { PICK_QUIT_ID, verbIdFor } from '../../src/core/picker.js'
import { settleUntil } from '../support/settle.js'
import { fakeClock } from '../support/harness.js'

const VERSION = '26.2'
const NAME = 'Probe'
const SERVER = 'sky:25565'
const BASELINE = readConfigurationBaseline()

const configWriter = mc.createSerializer({ state: 'configuration', isServer: true, version: VERSION })
const FEATURE_FLAGS = [{
  name: 'feature_flags',
  buffer: configWriter.createPacketBuffer({
    name: 'feature_flags',
    params: { features: ['minecraft:test'] }
  })
}]
const FEATURE_FLAGS_BUFFER = FEATURE_FLAGS[0].buffer

function records (lines, event) {
  return lines.filter(line => line.event === event).map(line => line.fields)
}

async function withPickerLane (run, { connectClaimedBody = () => ({ connected: true, warm: true }), onLog = null, clock = null, onPhase = null } = {}) {
  assert.notEqual(BASELINE, null, 'src/legs/configuration-baseline/26.2.json is committed')
  const lines = []
  const bots = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    configurationBaseline: BASELINE,
    pickerServers: () => ({ source: 'allowed', reason: null, rows: [{ name: SERVER }] }),
    getSnapshotConfig: () => BASELINE.replayFrames,
    wireMode: 'off',
    clock,
    onPhase,
    log: (event, fields) => {
      lines.push({ event, fields })
      onLog?.(event, fields)
    }
  })
  try {
    const { port } = await leg.listen()
    leg.setLoginStartHandler(() => ({ allowed: true, picker: true }))
    leg.setConnectClaimedBody(connectClaimedBody)
    const connect = () => {
      const bot = mc.createClient({
        host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
      })
      bot.on('error', () => {})
      bots.push(bot)
      return bot
    }
    return await run({ leg, lines, connect })
  } finally {
    for (const bot of bots) {
      try { bot.socket?.destroy() } catch { /* the client was already gone */ }
    }
    await leg.close()
  }
}

async function withDriverLane (run, { onPhase = null } = {}) {
  const lines = []
  const bots = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    getSnapshotConfig: () => FEATURE_FLAGS,
    wireMode: 'off',
    onPhase,
    log: (event, fields) => lines.push({ event, fields })
  })
  try {
    const { port } = await leg.listen()
    leg.setLoginStartHandler(() => ({ allowed: true, picker: false }))
    leg.setCoreAttach(() => ({ attached: true, replayed: 0 }))
    const bot = mc.createClient({
      host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
    })
    bot.on('error', () => {})
    bots.push(bot)
    let state = null
    bot.on('state', next => { state = next })
    await settleUntil(() => leg.metrics.attaches === 1 && state === 'play', 'the driver attach')
    return await run({ leg, lines, bot })
  } finally {
    for (const bot of bots) {
      try { bot.socket?.destroy() } catch { /* the client was already gone */ }
    }
    await leg.close()
  }
}

test('#1245 a picker round reports its phase and competing close paths dispose once', async () => {
  const clock = fakeClock()
  const phases = []
  await withPickerLane(async ({ leg, lines, connect }) => {
    const bot = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog')
    assert.ok(phases.some(change =>
      change.event === 'serve_picker' && change.from === 'configuring' && change.to === 'picker'),
    'the phase callback received the picker round: ' + JSON.stringify(phases))
    assert.equal(clock.pending, 1, 'the keep-alive timer is armed for the picker')

    bot.socket.destroy()
    await settleUntil(() => records(lines, 'frontClientEnd').length === 1, 'the end handler')
    assert.equal(clock.pending, 0, 'dispose cancelled the keep-alive timer')
    // Advancing the clock after disposal fires no keep-alive frame.
    clock.tick(60_000)
    assert.equal(leg.metrics.pickerKeepAlives, 0, 'no keep-alive fired after disposal')
    // A second close path after the socket has ended is a no-op.
    await leg.close()
    const closes = phases.filter(change => change.event === 'close')
    assert.equal(closes.length, 1, 'only one close transition reached the callback')
    assert.equal(closes[0].from, 'picker')
    assert.equal(closes[0].to, 'closed')
  }, { clock, onPhase: change => phases.push(change) })
})

test('#1245 a close during an opening round settles its queued write once across two close paths', async () => {
  const phases = []
  await withDriverLane(async ({ leg, lines }) => {
    assert.equal(leg.startReconfiguration({ reason: 'test' }).started, true)
    assert.ok(phases.some(change =>
      change.event === 'open_round' && change.from === 'play' && change.to === 'opening'),
    'the round opening reached the phase callback')

    let settled = 0
    let final = null
    const receipt = leg.writeRaw(
      FEATURE_FLAGS_BUFFER,
      { state: 'configuration', name: 'feature_flags' },
      {
        outcomes: true,
        onSettle: settledReceipt => {
          settled++
          final = { outcome: settledReceipt.outcome, reason: settledReceipt.reason }
        }
      }
    )[0]
    assert.deepEqual({ outcome: receipt.outcome, reason: receipt.reason }, { outcome: 'queued', reason: null })

    // The body end drains the queue and refuses later round writes. Close disposes
    // the record. The socket end is a third close path, and neither may settle the
    // receipt again or report a second close.
    leg.end('close_probe')
    const late = leg.writeRaw(
      FEATURE_FLAGS_BUFFER,
      { state: 'configuration', name: 'feature_flags' },
      { outcomes: true }
    )
    assert.equal(late.length, 1, 'the late write selected the still-open channel')
    assert.deepEqual({ outcome: late[0].outcome, reason: late[0].reason },
      { outcome: 'refused', reason: 'disposed' }, 'the drained round accepts no new write')
    await leg.close()
    await settleUntil(() => phases.some(change => change.event === 'close'),
      'the close transition')

    assert.equal(settled, 1, 'the queued write settled once')
    assert.deepEqual(final, { outcome: 'refused', reason: 'disposed' })
    assert.deepEqual({ outcome: receipt.outcome, reason: receipt.reason },
      { outcome: 'refused', reason: 'disposed' })
    const closes = phases.filter(change => change.event === 'close')
    assert.equal(closes.length, 1, 'only one close transition reached the callback')
    assert.equal(closes[0].from, 'opening')
    assert.equal(closes[0].to, 'closed')
  }, { onPhase: change => phases.push(change) })
})

test('#1245 cached replay stops on disposal and sends no finish to the writer', () => {
  let closed = false
  const written = []
  const interceptor = createConfigPathInterceptor({
    write: (name, params) => {
      written.push({ name, params })
      return true
    },
    writeRaw: (buffer, meta) => {
      written.push({ name: meta?.name ?? null })
      closed = true
      return false
    },
    isConfigurationState: () => true,
    cachedConfigFrames: [{ name: 'feature_flags', buffer: Buffer.from([1]) }],
    isClosed: () => closed
  })
  interceptor.write('finish_configuration', {})
  assert.deepEqual(written.map(entry => entry.name), ['feature_flags'],
    'the replay stopped after the refused frame and never wrote finish_configuration')
})

test('#1245 a buffered packet from a closed picker connection reaches no core handler', async () => {
  const dispatched = []
  await withPickerLane(async ({ leg, lines, connect }) => {
    leg.setServerboundHandler(payload => dispatched.push(payload))
    const bot = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog')
    bot.writeRaw(buildCustomClickAction({ state: 'configuration', id: PICK_QUIT_ID }))
    bot.writeRaw(buildCustomClickAction({ state: 'configuration', id: verbIdFor('claim', SERVER) }))
    await settleUntil(() => records(lines, 'frontClientEnd').length === 1, 'the closed picker to end')
    assert.deepEqual(dispatched.filter(payload => payload?.name === 'custom_click_action'), [],
      'input buffered behind the close reached no serverbound handler')
  })
})

test('#1245 pre-auth connections are not counted by clientCount', async () => {
  const lines = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    getSnapshotConfig: () => BASELINE.replayFrames,
    wireMode: 'off',
    log: (event, fields) => lines.push({ event, fields })
  })
  let socket = null
  try {
    const { port } = await leg.listen()
    socket = net.connect({ host: '127.0.0.1', port })
    socket.on('error', () => {})
    await settleUntil(() => leg.preAuthStats().inWindow === 1, 'the pre-auth socket')
    assert.equal(leg.clientCount, 0, 'a connection before login is not an installed client')
  } finally {
    socket?.destroy()
    await leg.close()
  }
})

test('#1245 startReconfiguration refuses an ended connection before writing', async () => {
  await withDriverLane(async ({ leg, lines }) => {
    const before = leg.metrics.reconfigurations
    leg.end('end_before_round')
    const late = leg.startReconfiguration({ reason: 'late' })
    assert.deepEqual({ started: late.started, reason: late.reason },
      { started: false, reason: 'disposed' })
    assert.equal(leg.metrics.reconfigurations, before, 'no start_configuration was written')
    assert.equal(records(lines, 'frontReconfigureRefused').at(-1)?.reason, 'disposed')
  })
})

test('#1245 a closed connection refuses every interceptor write without reaching the socket', () => {
  const written = []
  let closed = false
  const interceptor = createConfigPathInterceptor({
    write: (name, params) => {
      written.push({ name, params })
      return true
    },
    writeRaw: () => true,
    isConfigurationState: () => true,
    cachedConfigFrames: [],
    live: true,
    isClosed: () => closed
  })
  assert.equal(interceptor.write('keep_alive', { keepAliveId: 1n }), true)
  closed = true
  assert.equal(interceptor.write('keep_alive', { keepAliveId: 2n }), false,
    'a write after dispose does nothing and reports refused')
  assert.deepEqual(written.map(entry => entry.name), ['keep_alive'],
    'the closed connection handed no second frame to the socket writer')
})

test('#1245 a late dial from a closed generation cannot touch the next connection', async () => {
  let resolveDial
  const dial = new Promise(resolve => { resolveDial = resolve })
  let firstClosedResolve
  const firstClosed = new Promise(resolve => { firstClosedResolve = resolve })
  await withPickerLane(async ({ leg, lines, connect }) => {
    const first = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the first picker dialog')
    first.writeRaw(buildCustomClickAction({ state: 'configuration', id: verbIdFor('claim', SERVER) }))
    await settleUntil(() => records(lines, 'pickerClaimLanding').length === 1, 'the claim to start dialling')

    // Quit disposes the phase while the socket is still open, so the late dial
    // meets the closed generation rather than the socket's own end flag.
    first.writeRaw(buildCustomClickAction({ state: 'configuration', id: PICK_QUIT_ID }))
    await firstClosed
    assert.equal(records(lines, 'frontClientEnd').length, 0, 'the phase closed before the socket end')
    const firstClose = records(lines, 'connectionPhase').find(change => change.transition === 'close')
    assert.notEqual(firstClose, undefined)

    resolveDial({ connected: true, warm: true })
    await settleUntil(() => records(lines, 'pickerClaimAbandoned').length === 1, 'the late dial to be abandoned')
    assert.equal(records(lines, 'pickerClaimRestored').length, 0, 'the late dial landed nothing')
    assert.equal(leg.metrics.claimLanded, 0)
    assert.deepEqual(leg.channels, [], 'no channel opened on the closed generation')
    assert.deepEqual(leg.claims, [], 'and no claim survived')
    await settleUntil(() => records(lines, 'frontClientEnd').length === 1, 'the first connection to end')

    const second = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 2, 'the second picker dialog')
    const secondPicker = records(lines, 'connectionPhase')
      .filter(change => change.transition === 'serve_picker')
      .at(-1)
    assert.notEqual(secondPicker.generation, firstClose.generation,
      'the next connection is a new generation')
    const closes = records(lines, 'connectionPhase').filter(change => change.transition === 'close')
    assert.equal(closes.length, 1, 'only the first connection closed')
    assert.equal(leg.clientCount, 1, 'the next connection is the only one live')
    second.socket.destroy()
    await settleUntil(() => records(lines, 'frontClientEnd').length === 2, 'the second connection to end')
  }, {
    connectClaimedBody: () => dial,
    onLog: (event, fields) => {
      if (event === 'connectionPhase' && fields.transition === 'close') firstClosedResolve()
    }
  })
});
