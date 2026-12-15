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
