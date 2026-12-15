// The proxy notice path (#15): a refused transfer reaches the attached client
// as a synthetic advancement toast, and the advancement is removed in the same
// call, so the client's advancement state is unchanged afterwards. The notice
// also works when nothing is attached, and falls back to local system chat when
// the toast write fails.
//
// The fakes record what the core writes to the front leg; the packet shape is
// proved in test/core/notice.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { noticeId } from '../../src/core/notice.js'
import { makeCore, warmACore } from '../support/harness.js'

const PLAYER = '0d8ea4d6-0b44-472b-b0d3-bb3db38c2a44'
const BUFFER = name => Buffer.from(`backend:${name}`)

function attach ({ frontLeg, core }) {
  frontLeg.loginStart({ name: 'Bafbi', uuid: PLAYER })
  const result = core.attachPlayer({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(result.attached, true)
  return result
}

// A refusal: no target at all, so the session and the client stay put.
function refuseTransfer ({ backendLeg }) {
  backendLeg.deliver({ state: 'play', name: 'transfer', buffer: BUFFER('transfer'), data: { host: '', port: 0 } })
}

function noticeFramesWritten (frontLeg) {
  return frontLeg.frames().filter(frame => frame.name === 'advancements')
}

test('a refused transfer reaches the client as a toast and then removes it', () => {
  const rig = makeCore()
  warmACore(rig)
  attach(rig)

  refuseTransfer(rig)

  const written = noticeFramesWritten(rig.frontLeg)
  assert.equal(written.length, 2, 'the add and the removal')
  const [add, remove] = written
  assert.equal(add.kind, 'synth')
  assert.equal(remove.kind, 'synth')
  assert.equal(add.packet.advancementMapping.length, 1)
  const id = add.packet.advancementMapping[0].key
  assert.equal(id, noticeId(1))
  assert.equal(add.packet.advancementMapping[0].value.displayData.flags.show_toast, 1)
  assert.deepEqual(remove.packet.identifiers, [id], 'the removal names the id it added')
  assert.equal(remove.packet.reset, false)
  assert.deepEqual(remove.packet.advancementMapping, [])
  assert.equal(rig.core.metrics.noticesSent, 1)
  // The replaced path: the toast is the notice, so no chat line rides along.
  assert.equal(rig.frontLeg.frames().at(-1).name, 'advancements')
  assert.equal(rig.frontLeg.namesOf().includes('system_chat'), false)
})

test('the notice path runs with no client attached and reports what it delivered', () => {
  const rig = makeCore()
  warmACore(rig)
  assert.equal(rig.core.attached, false)

  // The front leg drops a write while nothing is attached, so the call says so
  // instead of claiming a delivery nobody saw. A caller decides whether to queue
  // the notice for the next attach.
  const result = rig.core.notice('A proxy action failed.')

  assert.deepEqual(result, { sent: false, kind: null, id: noticeId(1) })
  assert.equal(rig.core.metrics.noticesSent, 0)
  assert.equal(noticeFramesWritten(rig.frontLeg).length, 0)
  assert.match(rig.core.logs().join('\n'), /proxyNoticeUndelivered/)
})

test('a toast write that fails falls back to local system chat', () => {
  const rig = makeCore()
  warmACore(rig)
  attach(rig)

  const write = rig.frontLeg.write.bind(rig.frontLeg)
  rig.frontLeg.write = (name, packet, meta) => {
    if (name === 'advancements') throw new Error('serializer refused the frame')
    return write(name, packet, meta)
  }

  refuseTransfer(rig)

  const last = rig.frontLeg.frames().at(-1)
  assert.equal(last.name, 'system_chat')
  assert.match(last.packet.content.value.text.value, /could not follow/i)
  assert.equal(rig.core.metrics.noticeFallbacks, 1)
  const logged = rig.core.logs().join('\n')
  assert.match(logged, /proxyNoticeFailed/)
})

test('a mixed toast outcome sends the chat fallback only to the channel whose toast failed', () => {
  const rig = makeCore()
  warmACore(rig)
  attach(rig)

  const originalWrite = rig.frontLeg.write.bind(rig.frontLeg)
  const fallbackWrites = []
  rig.frontLeg.write = (name, packet, options = {}) => {
    if (name === 'advancements') {
      const removal = Array.isArray(packet?.identifiers) && packet.identifiers.length > 0
      return removal
        ? [
            { channel: 'driver', outcome: 'written', reason: null },
            { channel: 'spectator', outcome: 'refused', reason: 'state_mismatch' }
          ]
        : [
            { channel: 'driver', outcome: 'written', reason: null },
            { channel: 'spectator', outcome: 'refused', reason: 'state_mismatch' }
          ]
    }
    if (name === 'system_chat') {
      const channel = options.channel ?? null
      fallbackWrites.push(channel)
      return [{ channel, outcome: 'written', reason: null }]
    }
    return originalWrite(name, packet, options)
  }

  refuseTransfer(rig)

  assert.deepEqual(fallbackWrites, ['spectator'],
    'only the spectator, whose toast failed, gets the chat fallback')
  assert.equal(rig.core.metrics.noticesSent, 1)
  assert.equal(rig.core.metrics.noticeFallbacks, 1)
  assert.equal(rig.core.metrics.noticeGhosts, 0, 'the driver cleanup landed, so no ghost is counted')
})

test('a successful toast keeps the notice sent when another channel fails both toast and chat fallback', () => {
  const rig = makeCore()
  warmACore(rig)
  attach(rig)

  const originalWrite = rig.frontLeg.write.bind(rig.frontLeg)
  const fallbackWrites = []
  rig.frontLeg.write = (name, packet, options = {}) => {
    if (name === 'advancements') {
      return [
        { channel: 'driver', outcome: 'written', reason: null },
        { channel: 'spectator', outcome: 'refused', reason: 'state_mismatch' }
      ]
    }
    if (name === 'system_chat') {
      const channel = options.channel ?? null
      fallbackWrites.push(channel)
      return [{ channel, outcome: 'refused', reason: 'socket_ended' }]
    }
    return originalWrite(name, packet, options)
  }

  const result = rig.core.notice('A proxy action failed.')

  assert.deepEqual(fallbackWrites, ['spectator'], 'the failed channel still gets the chat attempt')
  assert.equal(result.sent, true, 'the driver toast keeps the notice delivered')
  assert.equal(result.kind, 'toast')
  assert.equal(rig.core.metrics.noticesSent, 1)
  assert.equal(rig.core.metrics.noticeFallbacks, 1)
  assert.equal(rig.core.metrics.noticeGhosts, 0)
})

test('a mixed toast outcome retries the removal only on the channel that kept the add', () => {
  const rig = makeCore()
  warmACore(rig)
  attach(rig)

  const originalWrite = rig.frontLeg.write.bind(rig.frontLeg)
  const advancementCalls = []
  rig.frontLeg.write = (name, packet, options = {}) => {
    if (name !== 'advancements') return originalWrite(name, packet, options)
    const channel = options.channel ?? null
    advancementCalls.push({ channel, removal: Array.isArray(packet?.identifiers) && packet.identifiers.length > 0 })
    if (!advancementCalls.at(-1).removal) {
      return [
        { channel: 'driver', outcome: 'written', reason: null },
        { channel: 'spectator', outcome: 'written', reason: null }
      ]
    }
    if (channel === null) {
      return [
        { channel: 'driver', outcome: 'refused', reason: 'socket_ended' },
        { channel: 'spectator', outcome: 'written', reason: null }
      ]
    }
    return [{ channel, outcome: 'refused', reason: 'socket_ended' }]
  }

  refuseTransfer(rig)

  assert.deepEqual(advancementCalls, [
    { channel: null, removal: false },
    { channel: null, removal: true },
    { channel: 'driver', removal: true }
  ], 'the failed removal is retried on the driver channel that accepted the add')
  assert.equal(rig.core.metrics.noticeFallbacks, 1, 'the incomplete toast falls back to chat')
  assert.equal(rig.core.metrics.noticeGhosts, 1, 'the driver keeps one advancement and counts one ghost')
  assert.equal(rig.core.metrics.noticesSent, 1)
  assert.match(rig.core.logs().join('\n'), /proxyNoticeGhost.*"channel":"driver"/)
})

test('the toast still shows after the backend cleared the flag for its own frames', () => {
  const rig = makeCore()
  warmACore(rig)
  attach(rig)

  // A backend that just granted a batch of advancements clears the flag to mute
  // the toast storm. That frame mutes its own toasts, not the proxy's notice.
  rig.backendLeg.deliver({
    state: 'play',
    name: 'advancements',
    buffer: BUFFER('advancements'),
    data: { reset: false, advancementMapping: [], identifiers: [], progressMapping: [], showAdvancements: false }
  })
  refuseTransfer(rig)

  const written = noticeFramesWritten(rig.frontLeg).slice(-2)
  assert.equal(written.length, 2)
  for (const frame of written) assert.equal(frame.packet.showAdvancements, true)
})

test('a refusal while the client is still configuring is logged, not written', () => {
  const rig = makeCore()
  rig.backendLeg.deliver({ state: 'configuration', name: 'registry_data', data: {} })
  rig.frontLeg.loginStart({ name: 'Bafbi', uuid: PLAYER })
  assert.equal(rig.core.attachConfiguringPlayer({ name: 'Bafbi', uuid: PLAYER }).attached, true)
  assert.equal(rig.core.attached, true)

  refuseTransfer(rig)

  assert.equal(rig.core.metrics.transfersRefused, 1)
  assert.equal(noticeFramesWritten(rig.frontLeg).length, 0, 'a play frame cannot reach a configuring client')
  assert.match(rig.core.logs().join('\n'), /transferNoticeSkipped/)
})

test('a refusal sends one notice per attach', () => {
  const rig = makeCore()
  warmACore(rig)
  attach(rig)

  refuseTransfer(rig)
  refuseTransfer(rig)

  assert.equal(rig.core.metrics.transfersRefused, 2)
  assert.equal(noticeFramesWritten(rig.frontLeg).length, 2, 'the second refusal is silent')
  assert.equal(rig.core.metrics.noticesSent, 1)

  // A fresh attach is a fresh notice.
  rig.core.detachPlayer({ reason: 'test_detach' })
  attach(rig)
  refuseTransfer(rig)
  assert.equal(noticeFramesWritten(rig.frontLeg).length, 4)
})

test('a notice with no text is refused instead of throwing', () => {
  const rig = makeCore()
  warmACore(rig)
  attach(rig)

  assert.deepEqual(rig.core.notice(''), { sent: false, kind: null, id: null })
  assert.equal(noticeFramesWritten(rig.frontLeg).length, 0)
  assert.match(rig.core.logs().join('\n'), /proxyNoticeRejected/)
})

test('the notice leaves the session cache alone', () => {
  const rig = makeCore()
  warmACore(rig)
  attach(rig)

  const before = rig.core.cache.snapshot().latest.map(frame => frame.name)
  refuseTransfer(rig)
  const after = rig.core.cache.snapshot().latest.map(frame => frame.name)

  assert.deepEqual(after, before, 'a synthetic frame is never cached')
  assert.equal(after.includes('advancements'), false)
})
