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
import os from 'node:os'
import path from 'node:path'
import mc from 'minecraft-protocol'

import { createConfigPathInterceptor, createLiveFrontLeg, createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { readConfigurationBaseline } from '../../src/legs/configuration-baseline.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'
import { buildCustomClickAction } from '../../src/core/dialog-codec.js'
import { PICK_QUIT_ID, verbIdFor } from '../../src/core/picker.js'
import { withSessionserver } from '../support/sessionserver.js'
import { settleUntil } from '../support/settle.js'
import { fakeClock } from '../support/harness.js'

const VERSION = '26.2'
const NAME = 'Probe'
const SERVER = 'sky:25565'
const BASELINE = readConfigurationBaseline()

const configWriter = mc.createSerializer({ state: 'configuration', isServer: true, version: VERSION })
const playWriter = mc.createSerializer({ state: 'play', isServer: true, version: VERSION })
const PLAY_KEEP_ALIVE = playWriter.createPacketBuffer({ name: 'keep_alive', params: { keepAliveId: 1n } })
const FEATURE_FLAGS = [{
  name: 'feature_flags',
  buffer: configWriter.createPacketBuffer({
    name: 'feature_flags',
    params: { features: ['minecraft:test'] }
  })
}]
const FEATURE_FLAGS_BUFFER = FEATURE_FLAGS[0].buffer
const FINISH_CONFIGURATION = configWriter.createPacketBuffer({ name: 'finish_configuration', params: {} })

function records (lines, event) {
  return lines.filter(line => line.event === event).map(line => line.fields)
}

async function withPickerLane (run, {
  connectClaimedBody = () => ({ connected: true, warm: true }),
  onLog = null,
  clock = null,
  onPhase = null,
  onPickerVerb = null,
  onPickerPick = null,
  getSnapshotConfig = () => BASELINE.replayFrames,
  wireMode = 'off',
  wireCheck = null,
  loginDecision = null
} = {}) {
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
    getSnapshotConfig,
    wireMode,
    wireCheck,
    clock,
    onPhase,
    onPickerVerb,
    onPickerPick,
    log: (event, fields) => {
      lines.push({ event, fields })
      onLog?.(event, fields)
    }
  })
  try {
    const { port } = await leg.listen()
    leg.setLoginStartHandler(() => loginDecision === null
      ? { allowed: true, picker: true }
      : loginDecision(leg))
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

async function withDriverLane (run, { onPhase = null, wireMode = 'off', wireCheck = null } = {}) {
  const lines = []
  const bots = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    getSnapshotConfig: () => FEATURE_FLAGS,
    wireMode,
    wireCheck,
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

test('#1245 a write queued from the opening callback settles once as refused on disposal', async () => {
  let lane = null
  let queuedReceipt = null
  let settled = 0
  let final = null
  await withDriverLane(async ({ leg }) => {
    lane = leg
    assert.equal(leg.startReconfiguration({ reason: 'callback' }).started, true)
    assert.notEqual(queuedReceipt, null, 'the opening callback queued a write')
    assert.deepEqual({ outcome: queuedReceipt.outcome, reason: queuedReceipt.reason },
      { outcome: 'queued', reason: null })
    await leg.close()
    assert.equal(settled, 1, 'disposal settled the queued write once')
    assert.deepEqual(final, { outcome: 'refused', reason: 'disposed' })
    assert.deepEqual({ outcome: queuedReceipt.outcome, reason: queuedReceipt.reason },
      { outcome: 'refused', reason: 'disposed' })
  }, {
    onPhase: change => {
      if (change.event !== 'open_round' || lane === null) return
      queuedReceipt = lane.writeRaw(
        FEATURE_FLAGS_BUFFER,
        { state: 'configuration', name: 'feature_flags' },
        {
          outcomes: true,
          onSettle: receipt => {
            settled++
            final = { outcome: receipt.outcome, reason: receipt.reason }
          }
        }
      )[0]
    }
  })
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

test('#1245 an acknowledgment callback sees the configuration table and no play frame reaches the socket', async () => {
  const checked = []
  let lane = null
  let ackRan = false
  let checkedMark = 0
  let configOutcome = null
  let playOutcome = null
  await withDriverLane(async ({ leg }) => {
    lane = leg
    assert.equal(leg.startReconfiguration({ reason: 'callback' }).started, true)
    await settleUntil(() => ackRan, 'the acknowledgment callback')
    assert.equal(configOutcome[0].outcome, 'written',
      'a configuration frame from the callback matches the configuration table')
    assert.deepEqual({ outcome: playOutcome[0].outcome, reason: playOutcome[0].reason },
      { outcome: 'refused', reason: 'state_mismatch' },
      'a play frame from the callback is refused in the configuration table')
    assert.deepEqual(checked.slice(checkedMark), [{ state: 'configuration', name: 'feature_flags' }],
      'only the configuration frame reached the wire check; no play frame reached the socket')
  }, {
    wireMode: 'warn',
    wireCheck: payload => {
      checked.push({ state: payload.state, name: payload.name })
      return { ok: true }
    },
    onPhase: change => {
      if (change.event !== 'acknowledge' || lane === null) return
      ackRan = true
      checkedMark = checked.length
      configOutcome = lane.writeRaw(
        FEATURE_FLAGS_BUFFER,
        { state: 'configuration', name: 'feature_flags' },
        { outcomes: true }
      )
      playOutcome = lane.writeRaw(
        PLAY_KEEP_ALIVE,
        { state: 'play', name: 'keep_alive' },
        { outcomes: true }
      )
    }
  })
})

test('#1245 a throwing state setter suppresses the acknowledgment transition and settles the queue once', async () => {
  const phases = []
  await withDriverLane(async ({ leg, lines }) => {
    const driver = leg.driver
    const state = driver.state
    Object.defineProperty(driver, 'state', {
      configurable: true,
      get: () => state,
      set: () => { throw new Error('state refused') }
    })
    assert.equal(leg.startReconfiguration({ reason: 'state_failure' }).started, true)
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
    await settleUntil(() => settled === 1, 'the queued write to settle after the state failure')
    assert.deepEqual(final, { outcome: 'refused', reason: 'state_failed' })
    assert.deepEqual({ outcome: receipt.outcome, reason: receipt.reason },
      { outcome: 'refused', reason: 'state_failed' })
    assert.equal(phases.some(change => change.event === 'acknowledge'), false,
      'no configuring transition was reported after the state setter failed')
    assert.equal(records(lines, 'frontReconfigureStateFailed').length, 1)
  }, { onPhase: change => phases.push(change) })
})

test('#1245 an acknowledgment callback write follows frames already queued', async () => {
  const checked = []
  let lane = null
  let ackRan = false
  let mark = 0
  let finishOutcome = null
  let queuedSettled = 0
  let queuedFinal = null
  await withDriverLane(async ({ leg }) => {
    lane = leg
    mark = checked.length
    assert.equal(leg.startReconfiguration({ reason: 'order' }).started, true)
    const receipt = leg.writeRaw(
      FEATURE_FLAGS_BUFFER,
      { state: 'configuration', name: 'feature_flags' },
      {
        outcomes: true,
        onSettle: settledReceipt => {
          queuedSettled++
          queuedFinal = { outcome: settledReceipt.outcome, reason: settledReceipt.reason }
        }
      }
    )[0]
    assert.deepEqual({ outcome: receipt.outcome, reason: receipt.reason }, { outcome: 'queued', reason: null })
    await settleUntil(() => ackRan && queuedSettled === 1, 'the acknowledgment callback and queued flush')
    assert.deepEqual(queuedFinal, { outcome: 'written', reason: null },
      'the queued frame was written before the callback finish, not refused after it')
    assert.deepEqual({ outcome: finishOutcome.outcome, reason: finishOutcome.reason },
      { outcome: 'written', reason: null })
    assert.deepEqual(checked.slice(mark), [
      { state: 'configuration', name: 'feature_flags' },
      { state: 'configuration', name: 'finish_configuration' }
    ], 'the queued frame reached the wire before the callback finish')
    assert.equal(leg.metrics.reconfigurationFramesQueued, 2,
      'the callback finish is counted in the same queued total')
    assert.equal(leg.metrics.reconfigurationFramesFlushed, 2)
    assert.equal(leg.metrics.reconfigurationFramesDropped, 0)
  }, {
    wireMode: 'warn',
    wireCheck: payload => {
      checked.push({ state: payload.state, name: payload.name })
      return { ok: true }
    },
    onPhase: change => {
      if (change.event !== 'acknowledge' || lane === null) return
      ackRan = true
      finishOutcome = lane.writeRaw(
        FINISH_CONFIGURATION,
        { state: 'configuration', name: 'finish_configuration' },
        { outcomes: true }
      )[0]
    }
  })
})

test('#1245 disposal from the acknowledgment callback settles both queued writes once', async () => {
  const phases = []
  let lane = null
  let closing = null
  let closeCalled = false
  let firstSettled = 0
  let secondSettled = 0
  let firstFinal = null
  let secondFinal = null
  let firstReceipt = null
  let secondReceipt = null
  let settledAtClose = null
  await withDriverLane(async ({ leg }) => {
    lane = leg
    assert.equal(leg.startReconfiguration({ reason: 'dispose_callback' }).started, true)
    firstReceipt = leg.writeRaw(
      FEATURE_FLAGS_BUFFER,
      { state: 'configuration', name: 'feature_flags' },
      {
        outcomes: true,
        onSettle: settledReceipt => {
          firstSettled++
          firstFinal = { outcome: settledReceipt.outcome, reason: settledReceipt.reason }
        }
      }
    )[0]
    assert.deepEqual({ outcome: firstReceipt.outcome, reason: firstReceipt.reason },
      { outcome: 'queued', reason: null })
    await settleUntil(() => closeCalled && closing !== null, 'the callback close')
    await closing
    assert.deepEqual(settledAtClose, { first: 1, second: 1 },
      'both receipts settled before lane.close() returned inside the callback')
    await settleUntil(() => firstSettled === 1 && secondSettled === 1, 'both receipts to remain settled once')
    assert.deepEqual(firstFinal, { outcome: 'refused', reason: 'disposed' })
    assert.deepEqual(secondFinal, { outcome: 'refused', reason: 'disposed' })
    assert.deepEqual({ outcome: firstReceipt.outcome, reason: firstReceipt.reason },
      { outcome: 'refused', reason: 'disposed' })
    assert.deepEqual({ outcome: secondReceipt.outcome, reason: secondReceipt.reason },
      { outcome: 'refused', reason: 'disposed' })
    assert.equal(leg.metrics.reconfigurationFramesFlushed, 0)
    assert.equal(phases.filter(change => change.event === 'close').length, 1)
  }, {
    onPhase: change => {
      phases.push(change)
      if (change.event !== 'acknowledge' || lane === null) return
      secondReceipt = lane.writeRaw(
        FINISH_CONFIGURATION,
        { state: 'configuration', name: 'finish_configuration' },
        {
          outcomes: true,
          onSettle: settledReceipt => {
            secondSettled++
            secondFinal = { outcome: settledReceipt.outcome, reason: settledReceipt.reason }
          }
        }
      )[0]
      closeCalled = true
      closing = lane.close()
      settledAtClose = { first: firstSettled, second: secondSettled }
    }
  })
})

test('#1245 closing from the opening callback leaves the round unstarted and recorded in order', async () => {
  const phases = []
  let lane = null
  let closing = null
  let closeCalled = false
  await withDriverLane(async ({ leg, lines }) => {
    lane = leg
    const started = leg.startReconfiguration({ reason: 'close_on_open' })
    assert.deepEqual({ started: started.started, reason: started.reason },
      { started: false, reason: 'disposed' })
    await settleUntil(() => closeCalled && closing !== null, 'the opening callback close')
    await closing
    assert.equal(leg.metrics.reconfigurations, 0)
    assert.equal(records(lines, 'frontReconfiguration').length, 0)
    assert.equal(records(lines, 'frontReconfigureRefused').at(-1)?.reason, 'disposed')
    const transitions = records(lines, 'connectionPhase')
      .filter(change => change.transition === 'open_round' || change.transition === 'close')
    assert.deepEqual(transitions.map(change => change.transition), ['open_round', 'close'],
      'the opening transition was recorded before the callback close')
    assert.equal(phases.filter(change => change.event === 'close').length, 1)
  }, {
    onPhase: change => {
      phases.push(change)
      if (change.event !== 'open_round' || lane === null) return
      closeCalled = true
      closing = lane.close()
    }
  })
})

test('#1245 closing from the picker callback stops before the offer and picker record', async () => {
  const phases = []
  let bodyQueries = 0
  let lane = null
  let closing = null
  let closeCalled = false
  await withPickerLane(async ({ leg, lines, connect }) => {
    lane = leg
    leg.setBodyServed(() => {
      bodyQueries++
      return null
    })
    connect()
    await settleUntil(() => closeCalled && closing !== null, 'the picker callback close')
    await closing
    assert.equal(bodyQueries, 0, 'the disposed picker asked the body nothing')
    assert.equal(records(lines, 'pickerServed').length, 0)
    assert.equal(leg.metrics.pickers, 0)
    const transitions = records(lines, 'connectionPhase')
      .filter(change => change.transition === 'serve_picker' || change.transition === 'close')
    assert.deepEqual(transitions.map(change => change.transition), ['serve_picker', 'close'],
      'the picker transition was recorded before the callback close')
    assert.equal(phases.filter(change => change.event === 'close').length, 1)
  }, {
    onPhase: change => {
      phases.push(change)
      if (change.event !== 'serve_picker' || lane === null) return
      closeCalled = true
      closing = lane.close()
    }
  })
})

test('#1245 closing from the play callback reports no reconfigured call-in', async () => {
  const phases = []
  const reconfigured = []
  const clientWriter = mc.createSerializer({ state: 'configuration', isServer: false, version: VERSION })
  const finishServerbound = clientWriter.createPacketBuffer({ name: 'finish_configuration', params: {} })
  let lane = null
  let closing = null
  let closeCalled = false
  await withDriverLane(async ({ leg, lines, bot }) => {
    lane = leg
    leg.setReconfiguredHandler(payload => reconfigured.push(payload))
    assert.equal(leg.startReconfiguration({ reason: 'close_on_play' }).started, true)
    await settleUntil(() => phases.some(change => change.event === 'acknowledge'), 'the acknowledgment')
    assert.equal(leg.writeRaw(
      FINISH_CONFIGURATION,
      { state: 'configuration', name: 'finish_configuration' }
    ), true)
    bot.writeRaw(finishServerbound)
    await settleUntil(() => closeCalled && closing !== null, 'the play callback close')
    await closing
    assert.deepEqual(reconfigured, [], 'the closed connection invoked no reconfigured call-in')
    assert.equal(records(lines, 'frontReconfigured').length, 0)
    assert.equal(leg.metrics.reconfigured, 0)
    assert.equal(phases.filter(change => change.event === 'close').length, 1)
  }, {
    onPhase: change => {
      phases.push(change)
      if (change.event !== 'play' || lane === null) return
      closeCalled = true
      closing = lane.close()
    }
  })
})

test('#1245 a throwing return-to-play setter closes the connection without reporting play', async () => {
  const phases = []
  const clientWriter = mc.createSerializer({ state: 'configuration', isServer: false, version: VERSION })
  const finishServerbound = clientWriter.createPacketBuffer({ name: 'finish_configuration', params: {} })
  await withDriverLane(async ({ leg, lines, bot }) => {
    assert.equal(leg.startReconfiguration({ reason: 'finish_state_failure' }).started, true)
    await settleUntil(() => phases.some(change => change.event === 'acknowledge'), 'the acknowledgment')
    const driver = leg.driver
    const state = driver.state
    Object.defineProperty(driver, 'state', {
      configurable: true,
      get: () => state,
      set: () => { throw new Error('state refused') }
    })
    assert.equal(leg.writeRaw(
      FINISH_CONFIGURATION,
      { state: 'configuration', name: 'finish_configuration' }
    ), true)
    bot.writeRaw(finishServerbound)
    await settleUntil(() => phases.some(change => change.event === 'close'), 'the close after the failed return to play')
    const opening = phases.findIndex(change => change.event === 'open_round')
    const after = phases.slice(opening)
    assert.deepEqual(after.map(change => change.from + '->' + change.to),
      ['play->opening', 'opening->configuring', 'configuring->awaiting_finish', 'awaiting_finish->closed'])
    assert.equal(after.some(change => change.to === 'play'), false, 'no play report was sent')
    assert.equal(after.filter(change => change.event === 'close').length, 1)
    assert.equal(records(lines, 'frontReconfigureStateFailed').length, 1)
  }, { onPhase: change => phases.push(change) })
})

test('#1245 a queued finish keeps the acknowledge phase reports consecutive', async () => {
  const phases = []
  await withDriverLane(async ({ leg }) => {
    assert.equal(leg.startReconfiguration({ reason: 'finish_queue' }).started, true)
    let settled = 0
    let final = null
    const receipt = leg.writeRaw(
      FINISH_CONFIGURATION,
      { state: 'configuration', name: 'finish_configuration' },
      {
        outcomes: true,
        onSettle: settledReceipt => {
          settled++
          final = { outcome: settledReceipt.outcome, reason: settledReceipt.reason }
        }
      }
    )[0]
    assert.deepEqual({ outcome: receipt.outcome, reason: receipt.reason }, { outcome: 'queued', reason: null })
    await settleUntil(() => settled === 1, 'the queued finish to flush')
    assert.deepEqual(final, { outcome: 'written', reason: null })
    const opening = phases.findIndex(change => change.event === 'open_round')
    assert.ok(opening >= 0, 'the round opening was reported')
    const after = phases.slice(opening)
    for (let i = 1; i < after.length; i++) {
      assert.equal(after[i].from, after[i - 1].to,
        `phase reports are consecutive at ${i}: ${after.map(c => c.from + '->' + c.to).join(', ')}`)
    }
    const acknowledged = after.findIndex(change => change.event === 'acknowledge')
    const finished = after.findIndex(change => change.event === 'finish')
    assert.ok(acknowledged >= 0 && finished > acknowledged,
      'the configuring report precedes the finish report: ' + after.map(c => c.event).join(', '))
  }, { onPhase: change => phases.push(change) })
})

test('#1245 a rejected queued frame closes after acknowledge and reports nothing later', async () => {
  const phases = []
  let reject = false
  await withDriverLane(async ({ leg }) => {
    reject = true
    assert.equal(leg.startReconfiguration({ reason: 'reject_queue' }).started, true)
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
    await settleUntil(() => settled === 1, 'the rejected queued frame to settle')
    assert.deepEqual(final, { outcome: 'refused', reason: 'wire_rejected' })
    const opening = phases.findIndex(change => change.event === 'open_round')
    assert.ok(opening >= 0, 'the round opening was reported')
    const after = phases.slice(opening)
    assert.deepEqual(after.map(change => change.from + '->' + change.to),
      ['play->opening', 'opening->configuring', 'configuring->closed'])
    assert.equal(after.at(-1).event, 'close', 'no transition was reported after closed')
    assert.equal(after.filter(change => change.event === 'close').length, 1)
  }, {
    onPhase: change => phases.push(change),
    wireMode: 'throw',
    wireCheck: payload => {
      if (reject && payload.state === 'configuration' && payload.name === 'feature_flags') {
        return { ok: false, code: 'leftover_bytes' }
      }
      return { ok: true }
    }
  })
})

test('#1245 spectate after close invokes no body callback or channel', async () => {
  let bodyCalls = 0
  await withPickerLane(async ({ leg, lines, connect }) => {
    leg.setSpectateBody(() => {
      bodyCalls++
      return { watching: true, body: SERVER }
    })
    connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog')
    const closing = leg.close()
    const answer = leg.spectate({ username: NAME, body: SERVER, server: SERVER })
    assert.equal(answer.watching, false)
    assert.equal(answer.reason, 'no_client', 'a disposed connection is not selectable')
    assert.equal(bodyCalls, 0, 'the disposed connection invoked no body callback')
    assert.equal(records(lines, 'channelOpen').length, 0, 'and opened no channel')
    assert.deepEqual(leg.channels, [])
    await closing
  })
})

test('#1245 a login decision callback that closes the leg stops before picker or channel setup', async () => {
  for (const picker of [true, false]) {
    let closing = null
    await withPickerLane(async ({ leg, lines, connect }) => {
      const bot = connect()
      await settleUntil(() => closing !== null, 'the login callback close')
      await closing
      assert.equal(records(lines, 'pickerServed').length, 0,
        'no picker served for a disposed decision')
      assert.equal(records(lines, 'attachAllowed').length, 0,
        'no attach allowed for a disposed decision')
      assert.equal(records(lines, 'channelOpen').length, 0,
        'no channel opened for a disposed decision')
      assert.equal(leg.metrics.allowed, 0)
      assert.equal(leg.metrics.pickers, 0)
      assert.deepEqual(leg.channels, [])
      bot.socket?.destroy()
    }, {
      loginDecision: leg => {
        closing = leg.close()
        return { allowed: true, picker }
      }
    })
  }
})

test('#1245 closing inside spectateBodyHandler opens no spectator channel', async () => {
  let bodyCalls = 0
  let closing = null
  await withPickerLane(async ({ leg, lines, connect }) => {
    leg.setSpectateBody(() => {
      bodyCalls++
      closing = leg.close()
      return { watching: true, body: SERVER }
    })
    const bot = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog')
    bot.writeRaw(buildCustomClickAction({ state: 'configuration', id: verbIdFor('spectate', SERVER) }))
    await settleUntil(() => closing !== null, 'the spectate callback close')
    await closing
    assert.equal(bodyCalls, 1)
    assert.equal(records(lines, 'channelOpen').length, 0, 'the disposed landing opened no channel')
    assert.equal(records(lines, 'spectateLanded').length, 0)
    assert.equal(leg.metrics.spectateLandings, 0)
    assert.deepEqual(leg.channels, [])
  })
})

test('#1245 closing during a picker click creates no claim and invokes no picker callback', async () => {
  let closeOnOffer = false
  let closing = null
  let verbCalls = 0
  await withPickerLane(async ({ leg, lines, connect }) => {
    leg.setBodyServed(() => {
      if (closeOnOffer) closing = leg.close()
      return null
    })
    const bot = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog')
    closeOnOffer = true
    bot.writeRaw(buildCustomClickAction({ state: 'configuration', id: verbIdFor('claim', SERVER) }))
    await settleUntil(() => closing !== null, 'the click callback close')
    await closing
    assert.equal(verbCalls, 0, 'the disposed click invoked no picker callback')
    assert.equal(records(lines, 'pickerClaim').length, 0, 'and recorded no claim')
    assert.equal(records(lines, 'pickerVerb').length, 0, 'and reported no verb')
    assert.deepEqual(leg.claims, [])
  }, {
    onPickerVerb: () => { verbCalls++ }
  })
})

test('#1245 a snapshot callback that closes the leg stops login before channel or configuring attach', async () => {
  for (const frames of [[], [FEATURE_FLAGS[0]]]) {
    let lane = null
    let closing = null
    let snapshots = 0
    let configuringCalls = 0
    await withPickerLane(async ({ leg, lines, connect }) => {
      lane = leg
      leg.setCoreAttachConfiguring(() => {
        configuringCalls++
        return { attached: true }
      })
      const bot = connect()
      await settleUntil(() => closing !== null, 'the snapshot callback close')
      await closing
      assert.equal(snapshots, 1)
      assert.equal(configuringCalls, 0, 'no configuring attach call-in after disposal')
      assert.equal(records(lines, 'channelOpen').length, 0, 'no driver channel opened')
      assert.equal(records(lines, 'attachConfiguring').length, 0, 'no configuring attach recorded')
      assert.deepEqual(leg.channels, [])
      bot.socket?.destroy()
    }, {
      loginDecision: () => ({ allowed: true, picker: false }),
      getSnapshotConfig: () => {
        snapshots++
        closing = lane.close()
        return frames
      }
    })
  }
})

test('#1245 a wire check that closes the leg writes nothing and refuses as disposed', async () => {
  let lane = null
  let closing = null
  let checks = 0
  await withDriverLane(async ({ leg, bot }) => {
    lane = leg
    const driver = leg.driver
    let rawWrites = 0
    const original = driver.writeRaw.bind(driver)
    driver.writeRaw = (...args) => {
      rawWrites++
      return original(...args)
    }
    bot.on('packet', (_data, meta) => {
      if (meta?.name === 'keep_alive') rawWrites++
    })
    const receipt = leg.writeRaw(
      PLAY_KEEP_ALIVE,
      { state: 'play', name: 'keep_alive' },
      { outcomes: true }
    )[0]
    assert.equal(checks, 1)
    assert.deepEqual({ outcome: receipt.outcome, reason: receipt.reason },
      { outcome: 'refused', reason: 'disposed' })
    assert.equal(rawWrites, 0, 'the underlying writer received nothing')
    await closing
  }, {
    wireMode: 'throw',
    wireCheck: payload => {
      if (payload.state === 'play' && payload.name === 'keep_alive') {
        checks++
        closing = lane.close()
      }
      return { ok: true }
    }
  })
})

test('#1245 a rejected finish reports no awaiting_finish transition to the body', async () => {
  const phases = []
  let rejectFinish = false
  await withDriverLane(async ({ leg, lines }) => {
    assert.equal(leg.startReconfiguration({ reason: 'test' }).started, true)
    await settleUntil(() => phases.some(change => change.event === 'acknowledge'),
      'the client to acknowledge the round')
    const phaseMark = phases.length
    const lineMark = lines.length
    rejectFinish = true
    const finish = configWriter.createPacketBuffer({ name: 'finish_configuration', params: {} })
    const answer = leg.writeRaw(finish,
      { state: 'configuration', name: 'finish_configuration' },
      { outcomes: true })
    assert.deepEqual({ outcome: answer[0].outcome, reason: answer[0].reason },
      { outcome: 'refused', reason: 'wire_rejected' })
    assert.equal(phases.slice(phaseMark).some(change => change.to === 'awaiting_finish'), false,
      'a rejected finish reported no awaiting_finish transition')
    assert.equal(records(lines.slice(lineMark), 'connectionPhase')
      .filter(change => change.transition === 'finish').length, 0)
    assert.equal(records(lines.slice(lineMark), 'configFinishedByCore').length, 0)
  }, {
    onPhase: change => phases.push(change),
    wireMode: 'throw',
    wireCheck: payload => {
      if (rejectFinish && payload.state === 'configuration' && payload.name === 'finish_configuration') {
        return { ok: false, code: 'leftover_bytes' }
      }
      return { ok: true }
    }
  })
})

test('#1245 a late online login callback after close reaches no review or picker', async () => {
  const PLAYER = '0d8ea4d6-0b44-472b-b0d3-bb3db38c2a44'
  let releaseSession = null
  const heldAnswer = callback => {
    releaseSession = () => callback(null, { id: PLAYER.replace(/-/g, ''), name: NAME })
  }
  await withSessionserver(heldAnswer, async () => {
    const lines = []
    const leg = createLiveFrontLeg({
      host: '127.0.0.1',
      port: 0,
      version: VERSION,
      attachWhitelistFile: path.join(os.tmpdir(), 'monoplayer-1245-nobody.json'),
      configurationBaseline: BASELINE,
      pickerServers: () => ({ source: 'allowed', reason: null, rows: [{ name: SERVER }] }),
      getSnapshotConfig: () => BASELINE.replayFrames,
      wireMode: 'off',
      log: (event, fields) => lines.push({ event, fields })
    })
    let bot = null
    try {
      const { port } = await leg.listen()
      leg.setLoginStartHandler(() => ({ allowed: true, picker: true }))
      bot = mc.createClient({
        host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
      })
      bot.on('error', () => {})
      await settleUntil(() => releaseSession !== null, 'the sessionserver to hold the login reply', 15_000)

      const closing = leg.close()
      releaseSession()
      await closing
      await new Promise(resolve => setTimeout(resolve, 25))

      assert.equal(records(lines, 'frontLoginReview').length, 0,
        'the closed connection was not reviewed')
      assert.equal(records(lines, 'pickerServed').length, 0,
        'the closed connection served no picker')
      assert.equal(leg.metrics.allowed, 0)
      assert.equal(leg.metrics.pickers, 0)
    } finally {
      try { bot?.socket?.destroy() } catch { /* the client was already gone */ }
      await leg.close()
    }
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

test('#1245 a claim landing stops when the wire check rejects a later cached frame', async () => {
  const body = [
    { name: 'reset_chat', buffer: configWriter.createPacketBuffer({ name: 'reset_chat', params: {} }) },
    FEATURE_FLAGS[0]
  ]
  let reject = false
  let finishes = 0
  await withPickerLane(async ({ leg, lines, connect }) => {
    const bot = connect()
    bot.on('finish_configuration', () => finishes++)
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog')
    reject = true
    bot.writeRaw(buildCustomClickAction({ state: 'configuration', id: verbIdFor('claim', SERVER) }))
    await settleUntil(() => records(lines, 'wireReject').length === 1 &&
      records(lines, 'pickerClaimReleased').length === 1, 'the rejected landing frame and the end')
    assert.equal(records(lines, 'pickerClaimLanded').length, 0,
      'a landing disposed mid-replay reports no success')
    assert.equal(leg.metrics.claimLanded, 0)
    assert.equal(finishes, 0, 'no finish_configuration reached the client after disposal')
    assert.equal(records(lines, 'connectionPhase').filter(change => change.transition === 'close').length, 1,
      'the connection closed once on the rejected landing frame')
  }, {
    getSnapshotConfig: () => body,
    wireMode: 'throw',
    wireCheck: payload => {
      if (reject && payload.state === 'configuration' && payload.name === 'feature_flags') {
        return { ok: false, code: 'leftover_bytes' }
      }
      return { ok: true }
    }
  })
})

test('#1245 a spectator landing stops when the wire check rejects a later cached frame', async () => {
  const body = [
    { name: 'reset_chat', buffer: configWriter.createPacketBuffer({ name: 'reset_chat', params: {} }) },
    FEATURE_FLAGS[0]
  ]
  let reject = false
  let finishes = 0
  await withPickerLane(async ({ leg, lines, connect }) => {
    leg.setSpectateBody(({ server }) => ({ watching: true, body: server }))
    const bot = connect()
    bot.on('finish_configuration', () => finishes++)
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog')
    reject = true
    bot.writeRaw(buildCustomClickAction({ state: 'configuration', id: verbIdFor('spectate', SERVER) }))
    await settleUntil(() => records(lines, 'wireReject').length === 1 &&
      records(lines, 'frontClientEnd').length === 1, 'the rejected landing frame and the end')
    assert.equal(records(lines, 'spectateLanded').length, 0,
      'a landing disposed mid-replay reports no success')
    assert.equal(leg.metrics.spectateLandings, 0)
    assert.equal(finishes, 0, 'no finish_configuration reached the client after disposal')
    assert.equal(records(lines, 'connectionPhase').filter(change => change.transition === 'close').length, 1,
      'the connection closed once on the rejected landing frame')
  }, {
    getSnapshotConfig: () => body,
    wireMode: 'throw',
    wireCheck: payload => {
      if (reject && payload.state === 'configuration' && payload.name === 'feature_flags') {
        return { ok: false, code: 'leftover_bytes' }
      }
      return { ok: true }
    }
  })
})

test('#1245 a buffered settings packet from a closed connection updates no channel or log', async () => {
  await withPickerLane(async ({ leg, lines, connect }) => {
    const bot = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog')
    const before = records(lines, 'clientInformationNoChannel').length
    const seen = []
    leg.setClientSettingsHandler(payload => seen.push(payload))
    bot.writeRaw(buildCustomClickAction({ state: 'configuration', id: PICK_QUIT_ID }))
    bot.write('settings', { locale: 'en_us' })
    await settleUntil(() => records(lines, 'frontClientEnd').length === 1, 'the closed picker to end')
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(records(lines, 'clientInformationNoChannel').length, before,
      'the buffered settings reached no channel path')
    assert.deepEqual(seen, [], 'the buffered settings reached no core handler')
  })
})

test('#1245 a buffered playerJoin from a closed connection reaches no attach', async () => {
  await withPickerLane(async ({ leg, lines, connect }) => {
    const attaches = []
    leg.setCoreAttach(payload => {
      attaches.push(payload)
      return { attached: true, replayed: 0 }
    })
    const bot = connect()
    await settleUntil(() => records(lines, 'pickerDialog').length === 1, 'the picker dialog')
    const clientWriter = mc.createSerializer({ state: 'configuration', isServer: false, version: VERSION })
    const finishBuffer = clientWriter.createPacketBuffer({ name: 'finish_configuration', params: {} })
    bot.writeRaw(buildCustomClickAction({ state: 'configuration', id: PICK_QUIT_ID }))
    bot.writeRaw(finishBuffer)
    await settleUntil(() => records(lines, 'pickerQuit').length === 1, 'the quit to close the phase')
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.deepEqual(records(lines, 'configResolved'), [], 'the buffered join reached no config record')
    assert.deepEqual(attaches, [], 'the buffered join reached no core attach')
  })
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
    await settleUntil(() => records(lines, 'frontClientEnd').length === 1, 'the first connection to end')
    assert.equal(records(lines, 'pickerClaimRestored').length, 0, 'the late dial landed nothing')
    assert.equal(leg.metrics.claimLanded, 0)
    assert.deepEqual(leg.channels, [], 'no channel opened on the closed generation')
    assert.deepEqual(leg.claims, [], 'and no claim survived')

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
