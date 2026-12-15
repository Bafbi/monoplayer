// #1244, #1125: the attach record and its counters derive from per-channel write outcomes.
//
// Seam: the fake front leg on the integration rig, patched so one attach's replay answers
// one written, one queued, one withheld and one refused frame. The record, the attach
// event and the core's counters must each say what happened, and a withheld frame must
// never be counted or logged as a refusal.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { synthAttach } from '../../src/core/join-synth.js'
import { makeCore, warmACore } from '../support/harness.js'

const PLAYER = '0d8ea4d6-0b44-472b-b0d3-bb3db38c2a44'
const SCRIPT = [
  { outcome: 'written', reason: null },
  { outcome: 'queued', reason: null },
  { outcome: 'withheld', reason: 'view_range' },
  { outcome: 'refused', reason: 'state_mismatch' }
]

function warmRig () {
  const logLines = []
  const rig = makeCore({ logLines })
  warmACore(rig)
  const events = []
  rig.core.on('attach', event => events.push(event))
  return { rig, events, logLines }
}

function attachRecord (logLines) {
  const records = logLines.filter(line => line.event === 'attach')
  assert.equal(records.length, 1, 'one attach writes one record')
  return records[0]
}

test('#1244 one written, queued, withheld and refused frame through the same attach', () => {
  const control = warmRig()
  control.rig.core.attachPlayer({ name: 'Bafbi', uuid: PLAYER })
  const controlRecord = attachRecord(control.logLines)

  const { rig, events, logLines } = warmRig()
  const frames = synthAttach({
    snapshot: rig.core.cache.snapshot(),
    pose: rig.core.session.currentPose
  }).frames
  assert.ok(frames.length >= SCRIPT.length, 'the replay carries enough frames to script four outcomes')
  const lostCached = frames.slice(0, SCRIPT.length)
    .filter((frame, index) => frame.synth !== 'position' && SCRIPT[index].outcome !== 'written').length

  let index = 0
  for (const method of ['write', 'writeRaw']) {
    rig.frontLeg[method] = () => {
      const scripted = SCRIPT[index] ?? { outcome: 'written', reason: null }
      index++
      return [{ channel: 'channel-1', outcome: scripted.outcome, reason: scripted.reason }]
    }
  }

  const outcome = rig.core.attachPlayer({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(outcome.attached, true, 'the attach ran')
  const record = attachRecord(logLines)
  assert.equal(record.replayed, controlRecord.replayed - lostCached,
    'only the written outcome counts as replayed')
  assert.equal(record.queued, 1, 'the queued outcome is named apart from written')
  assert.equal(record.withheld, 1, 'the withheld outcome is named apart from refused')
  assert.equal(record.refused, 1, 'the refused outcome is the one refusal')

  assert.equal(rig.core.metrics.framesReplayed, record.replayed)
  assert.equal(rig.core.metrics.replayFramesQueued, 1)
  assert.equal(rig.core.metrics.replayFramesWithheld, 1)
  assert.equal(rig.core.metrics.replayFramesRefused, 1)

  const refusedLines = logLines.filter(line => line.event === 'replayFrameRefused')
  assert.equal(refusedLines.length, 1, 'one line names the refused frame')
  assert.equal(refusedLines[0].frame, frames[3].name)
  const withheldLines = logLines.filter(line => line.event === 'replayFrameWithheld')
  assert.equal(withheldLines.length, 1, 'the withheld frame has its own line')
  assert.equal(withheldLines[0].frame, frames[2].name)
  assert.equal(withheldLines[0].withheld, 'view_range')

  const [event] = events
  assert.equal(event.replayed, record.replayed)
  assert.equal(event.queued, 1)
  assert.equal(event.withheld, 1)
  assert.equal(event.refused, 1)
})

test('#1244 a queued configuration frame counts its relay once when it settles written', () => {
  const rig = makeCore()
  const queued = []
  rig.frontLeg.writeRaw = (buffer, meta, options = {}) => {
    const receipt = { channel: 'driver', outcome: 'queued', reason: null }
    queued.push({ receipt, onSettle: options.onSettle })
    return [receipt]
  }
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  rig.frontLeg.loginStart({ name: 'Bafbi', uuid: PLAYER })
  rig.core.attachConfiguringPlayer({ name: 'Bafbi', uuid: PLAYER })
  rig.backendLeg.deliver({ state: 'configuration', name: 'select_known_packs', data: {} })
  assert.ok(queued.length >= 2, 'the cached and live configuration frames were queued')
  assert.equal(rig.core.metrics.configFramesRelayed, 0, 'nothing written yet counts nothing')
  for (const item of queued) {
    item.receipt.outcome = 'written'
    item.receipt.reason = null
    item.onSettle(item.receipt)
    item.onSettle(item.receipt)
  }
  assert.equal(rig.core.metrics.configFramesRelayed, queued.length,
    'each queued frame counted once when its receipt settled written')

  const refusedRig = makeCore()
  refusedRig.frontLeg.writeRaw = () => [{ channel: 'driver', outcome: 'refused', reason: 'state_mismatch' }]
  refusedRig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  refusedRig.frontLeg.loginStart({ name: 'Bafbi', uuid: PLAYER })
  refusedRig.core.attachConfiguringPlayer({ name: 'Bafbi', uuid: PLAYER })
  refusedRig.backendLeg.deliver({ state: 'configuration', name: 'select_known_packs', data: {} })
  assert.equal(refusedRig.core.metrics.configFramesRelayed, 0,
    'a refused configuration frame does not count as relayed')
})

test('#1244 a refused dialog write counts neither a relay nor a re-send', () => {
  const rig = makeCore()
  warmACore(rig)
  rig.frontLeg.loginStart({ name: 'Bafbi', uuid: PLAYER })
  rig.core.attachPlayer({ name: 'Bafbi', uuid: PLAYER, includeConfig: false })
  const originalWriteRaw = rig.frontLeg.writeRaw
  rig.frontLeg.writeRaw = (buffer, meta, options = {}) =>
    meta?.name === 'show_dialog'
      ? [{ channel: 'driver', outcome: 'refused', reason: 'socket_ended' }]
      : originalWriteRaw(buffer, meta, options)
  rig.backendLeg.deliver({ state: 'play', name: 'show_dialog', buffer: Buffer.from('dialog') })
  assert.equal(rig.core.metrics.controlDialogsRelayed, 0,
    'a refused live dialog is not counted as relayed')
  assert.equal(rig.core.pendingDialog.held, true, 'the dialog stays held for a later client')

  const resend = makeCore()
  resend.backendLeg.deliver({ state: 'play', name: 'show_dialog', buffer: Buffer.from('held') })
  resend.frontLeg.loginStart({ name: 'Bafbi', uuid: PLAYER })
  const originalResendWrite = resend.frontLeg.writeRaw
  resend.frontLeg.writeRaw = (buffer, meta, options = {}) =>
    meta?.name === 'show_dialog'
      ? [{ channel: 'driver', outcome: 'refused', reason: 'socket_ended' }]
      : originalResendWrite(buffer, meta, options)
  resend.core.attachPlayer({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(resend.core.metrics.controlDialogsResent, 0,
    'a refused re-sent dialog is not counted as sent')
  assert.equal(resend.core.pendingDialog.held, true, 'the held dialog stays held')
})

const PACK_UUID = 'c1ee6e3e-0000-4000-8000-00000000c1ee'
const packFrame = name => ({
  state: 'configuration',
  name,
  buffer: Buffer.from('pack:' + name),
  data: { uuid: PACK_UUID, url: 'https://example.invalid/pack.zip', hash: '', forced: false, prompt: null }
})

function configuringRig () {
  const rig = makeCore()
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  rig.frontLeg.loginStart({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(rig.core.attachConfiguringPlayer({ name: 'Bafbi', uuid: PLAYER }).attached, true)
  return rig
}

function settleQueued (entry, outcome) {
  entry.receipt.outcome = outcome
  entry.receipt.reason = outcome === 'written' ? null : 'socket_ended'
  entry.onSettle(entry.receipt)
}

test('#1244 a queued configuration resource pack counts its relay only when its receipt settles written', () => {
  const rig = configuringRig()
  const queued = []
  rig.frontLeg.writeRaw = (buffer, meta, options = {}) => {
    const receipt = { channel: 'driver', outcome: 'queued', reason: null }
    queued.push({ receipt, onSettle: options.onSettle, name: meta?.name ?? null, state: meta?.state ?? null })
    return [receipt]
  }

  rig.backendLeg.deliver(packFrame('add_resource_pack'))
  assert.equal(queued.length, 1, 'the configuration pack was queued')
  assert.equal(queued[0].state, 'configuration', 'the queued frame is a configuration frame')
  assert.equal(rig.core.metrics.resourcePacksRelayed, 0, 'a queued pack is not relayed yet')
  assert.equal(rig.core.logs().filter(line => line.includes('resourcePackRelayRefused')).length, 0,
    'a queued pack is not logged as refused')
  settleQueued(queued[0], 'written')
  assert.equal(rig.core.metrics.resourcePacksRelayed, 1,
    'the added pack counts once when its queue receipt settles written')
  assert.equal(rig.core.logs().filter(line => line.includes('resourcePackRelayed')).length, 1)

  rig.backendLeg.deliver(packFrame('remove_resource_pack'))
  assert.equal(queued.length, 2, 'the removal was queued too')
  assert.equal(queued[1].state, 'configuration')
  settleQueued(queued[1], 'written')
  assert.equal(rig.core.metrics.resourcePacksRelayed, 2,
    'the removed pack also counts once on a written settlement')

  const refused = configuringRig()
  const refusedQueue = []
  refused.frontLeg.writeRaw = (buffer, meta, options = {}) => {
    const receipt = { channel: 'driver', outcome: 'queued', reason: null }
    refusedQueue.push({ receipt, onSettle: options.onSettle, state: meta?.state ?? null })
    return [receipt]
  }
  refused.backendLeg.deliver(packFrame('add_resource_pack'))
  assert.equal(refusedQueue[0].state, 'configuration')
  assert.equal(refused.core.metrics.resourcePacksRelayed, 0)
  settleQueued(refusedQueue[0], 'refused')
  assert.equal(refused.core.metrics.resourcePacksRelayed, 0,
    'a refused addition settlement does not count as relayed')
  assert.equal(refused.core.logs().filter(line => line.includes('resourcePackRelayRefused')).length, 1,
    'the refused addition settlement is logged once')

  refused.backendLeg.deliver(packFrame('remove_resource_pack'))
  assert.equal(refusedQueue.length, 2, 'the configuration removal was queued too')
  assert.equal(refusedQueue[1].state, 'configuration')
  settleQueued(refusedQueue[1], 'refused')
  assert.equal(refused.core.metrics.resourcePacksRelayed, 0,
    'a refused removal settlement does not count as relayed')
  assert.equal(refused.core.logs().filter(line => line.includes('resourcePackRelayed')).length, 0)
})

test('#1244 a queued configuration dialog reports one relay after the driver settles and no premature failure', () => {
  const conduct = () => ({ state: 'configuration', name: 'code_of_conduct', buffer: Buffer.from('conduct'), data: {} })

  const rig = configuringRig()
  let queued = null
  rig.frontLeg.writeRaw = (buffer, meta, options = {}) => {
    const receipt = { channel: 'driver', outcome: 'queued', reason: null }
    queued = { receipt, onSettle: options.onSettle }
    return [receipt, { channel: 'spectator', outcome: 'refused', reason: 'state_mismatch' }]
  }
  rig.backendLeg.deliver(conduct())
  assert.equal(rig.core.metrics.controlDialogsRelayed, 0)
  assert.equal(rig.core.logs().filter(line => line.includes('controlDialogRelayFailed')).length, 0,
    'the spectator refusal waits while the driver dialog is queued')
  settleQueued(queued, 'written')
  assert.equal(rig.core.metrics.controlDialogsRelayed, 1)
  assert.equal(rig.core.logs().filter(line => line.includes('controlDialogRelayed')).length, 1)
  assert.equal(rig.core.logs().filter(line => line.includes('controlDialogRelayFailed')).length, 0,
    'the flushed dialog is not also reported as failed')

  const refused = configuringRig()
  let refusedDialog = null
  refused.frontLeg.writeRaw = (buffer, meta, options = {}) => {
    const receipt = { channel: 'driver', outcome: 'queued', reason: null }
    refusedDialog = { receipt, onSettle: options.onSettle }
    return [receipt, { channel: 'spectator', outcome: 'refused', reason: 'state_mismatch' }]
  }
  refused.backendLeg.deliver(conduct())
  settleQueued(refusedDialog, 'refused')
  assert.equal(refused.core.metrics.controlDialogsRelayed, 0,
    'a refused dialog settlement does not count as relayed')
  assert.equal(refused.core.logs().filter(line => line.includes('controlDialogRelayFailed')).length, 1,
    'the failed settlement is logged once')
  assert.equal(refused.core.logs().filter(line => line.includes('controlDialogRelayed')).length, 0)
})

test('#1244 a queued driver and a refused spectator report one pack relay when the driver settles written', () => {
  const rig = configuringRig()
  let queued = null
  rig.frontLeg.writeRaw = (buffer, meta, options = {}) => {
    const receipt = { channel: 'driver', outcome: 'queued', reason: null }
    queued = { receipt, onSettle: options.onSettle }
    return [receipt, { channel: 'spectator', outcome: 'refused', reason: 'state_mismatch' }]
  }
  rig.backendLeg.deliver(packFrame('add_resource_pack'))
  assert.equal(rig.core.metrics.resourcePacksRelayed, 0)
  assert.equal(rig.core.logs().filter(line => line.includes('resourcePackRelayRefused')).length, 0,
    'the spectator refusal waits while the driver attempt is queued')
  settleQueued(queued, 'written')
  assert.equal(rig.core.metrics.resourcePacksRelayed, 1,
    'the driver flush counts the pack as relayed once')
  assert.equal(rig.core.logs().filter(line => line.includes('resourcePackRelayed')).length, 1)
  assert.equal(rig.core.logs().filter(line => line.includes('resourcePackRelayRefused')).length, 0,
    'and the settled relay is never also reported as refused')
})

test('#1244 a frame written on one channel and withheld from another counts both outcomes', () => {
  const control = warmRig()
  control.rig.core.attachPlayer({ name: 'Bafbi', uuid: PLAYER })
  const controlRecord = attachRecord(control.logLines)

  const { rig, logLines } = warmRig()
  rig.frontLeg.write = () => [{ channel: 'driver', outcome: 'written', reason: null }]
  rig.frontLeg.writeRaw = () => [
    { channel: 'driver', outcome: 'written', reason: null },
    { channel: 'spectator', outcome: 'withheld', reason: 'view_range' }
  ]
  rig.core.attachPlayer({ name: 'Bafbi', uuid: PLAYER })
  const record = attachRecord(logLines)
  assert.equal(record.withheld, controlRecord.replayed,
    'every cached frame was also withheld from the spectated channel, and counted')
  assert.equal(record.replayed, controlRecord.replayed,
    'and every written outcome still counts as replayed')
  assert.equal(rig.core.metrics.replayFramesWithheld, controlRecord.replayed)
  assert.equal(logLines.filter(line => line.event === 'replayFrameWithheld').length, controlRecord.replayed)
})
