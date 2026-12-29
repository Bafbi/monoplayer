// #1245: one phase record per front connection owns its phase, queue, deadline
// and keep-alive. The lifecycle table is data, and the cases walk every legal
// edge. An illegal transition fails. dispose() is idempotent, cancels timers and
// pending writes, and refuses later work. A closed generation cannot be used again.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  CONNECTION_PHASES,
  CONNECTION_TRANSITIONS,
  createConnectionPhase
} from '../../src/core/connection-phase.js'
import { fakeClock } from '../support/harness.js'

const P = CONNECTION_PHASES
const timerClock = () => fakeClock()

function recordToPlay (phase) {
  phase.finishWritten()
  phase.enterPlay()
  return phase
}

test('#1245 the lifecycle table is frozen data over the six phases', () => {
  assert.deepEqual(Object.values(P).sort(),
    ['awaiting_finish', 'closed', 'configuring', 'opening', 'picker', 'play'])
  assert.equal(Object.isFrozen(CONNECTION_TRANSITIONS), true)
  for (const [event, edges] of Object.entries(CONNECTION_TRANSITIONS)) {
    assert.equal(Object.isFrozen(edges), true, event + ' is frozen')
    for (const [from, to] of Object.entries(edges)) {
      assert.ok(Object.values(P).includes(from), event + ' names a phase on the left: ' + from)
      assert.ok(Object.values(P).includes(to), event + ' names a phase on the right: ' + to)
    }
  }
  assert.deepEqual(CONNECTION_TRANSITIONS.close.picker, P.CLOSED)
  assert.deepEqual(CONNECTION_TRANSITIONS.open_round, { play: P.OPENING })
  assert.deepEqual(CONNECTION_TRANSITIONS.abort, {
    configuring: P.PLAY,
    awaiting_finish: P.PLAY
  }, 'abort returns to play only when no round queue exists')
})

test('#1245 every legal edge transitions once and reports the change, and illegal ones throw', () => {
  const clock = timerClock()
  const seen = []
  const phase = createConnectionPhase({ clock, onPhase: change => seen.push(change) })

  assert.equal(phase.phase, P.CONFIGURING, 'a connection begins configuring')
  phase.servePicker()
  assert.equal(phase.phase, P.PICKER)
  phase.leavePicker()
  assert.equal(phase.phase, P.CONFIGURING)
  phase.finishWritten()
  assert.equal(phase.phase, P.AWAITING_FINISH)
  assert.throws(() => phase.servePicker(), /cannot serve_picker from awaiting_finish/)
  phase.enterPlay()
  assert.equal(phase.phase, P.PLAY)
  assert.equal(phase.awaitingReconfigurationFinish, false, 'an initial finish is not a reconfiguration')
  assert.throws(() => phase.servePicker(), /cannot serve_picker from play/)
  phase.openRound()
  assert.equal(phase.phase, P.OPENING)
  const acknowledged = phase.acknowledge()
  assert.deepEqual({ acknowledged: acknowledged.acknowledged, entries: acknowledged.entries }, { acknowledged: true, entries: [] })
  assert.equal(phase.phase, P.CONFIGURING)
  phase.finishWritten()
  assert.equal(phase.phase, P.AWAITING_FINISH)
  assert.equal(phase.awaitingReconfigurationFinish, true, 'the reconfiguration round awaits its finish')
  phase.enterPlay()
  assert.equal(phase.phase, P.PLAY)
  phase.dispose()
  assert.equal(phase.phase, P.CLOSED)

  assert.deepEqual(seen.map(change => change.from + '->' + change.to),
    ['configuring->picker', 'picker->configuring', 'configuring->awaiting_finish',
      'awaiting_finish->play', 'play->opening', 'opening->configuring',
      'configuring->awaiting_finish', 'awaiting_finish->play', 'play->closed'])
  assert.equal(seen[0].event, 'serve_picker')
  assert.equal(seen.at(-1).event, 'close')

  // An edge a phase does not have fails, both while running and after close.
  assert.throws(() => phase.servePicker(), /cannot serve_picker from closed/)
})

test('#1245 a close during an opening round cancels timers and queued writes, and advancing the clock changes nothing', () => {
  const clock = timerClock()
  const phase = recordToPlay(createConnectionPhase({ clock }))
  phase.openRound()

  const a = { name: 'a' }
  const b = { name: 'b' }
  assert.deepEqual(
    [phase.write(a, { max: 2 }), phase.write(b, { max: 2 })].map(result => result.outcome),
    ['queued', 'queued']
  )
  assert.equal(phase.queueLength, 2)
  assert.equal(phase.opening, true)

  let deadlineFired = 0
  let keepAliveTicks = 0
  assert.equal(phase.armDeadline(1000, () => { deadlineFired++ }), true)
  assert.equal(phase.armKeepAlive(50, () => { keepAliveTicks++ }), true)
  assert.equal(clock.pending, 2)
  assert.equal(phase.deadlineArmed, true)
  assert.equal(phase.keepAliveArmed, true)

  const generation = phase.generation
  const closed = phase.dispose()
  assert.equal(closed.disposed, true)
  assert.equal(closed.from, P.OPENING)
  assert.deepEqual(closed.queued, [a, b], 'every pending write comes back to settle once')
  assert.equal(phase.queueLength, 0)
  assert.equal(phase.phase, P.CLOSED)
  assert.equal(phase.closed, true)
  assert.equal(phase.generation, generation, 'the closed generation keeps its id')
  assert.equal(phase.isCurrent(generation), false, 'and is no longer current')
  assert.equal(phase.deadlineArmed, false)
  assert.equal(phase.keepAliveArmed, false)
  assert.equal(clock.pending, 0, 'both timers were cleared')

  // Competing close path: a second dispose is a no-op with no queue to settle again.
  const again = phase.dispose()
  assert.equal(again.disposed, false)
  assert.deepEqual(again.queued, [])

  // Advancing the clock after disposal runs neither the expiry nor a keep-alive tick.
  clock.tick(10_000)
  assert.equal(deadlineFired, 0)
  assert.equal(keepAliveTicks, 0)

  // A write after dispose does nothing and reports refused.
  const late = phase.write({ name: 'late' })
  assert.deepEqual(
    { outcome: late.outcome, reason: late.reason },
    { outcome: 'refused', reason: 'disposed' }
  )
  assert.equal(phase.queueLength, 0)
  assert.equal(clock.pending, 0)

  // An old generation cannot touch the next connection.
  const next = createConnectionPhase({ clock })
  assert.notEqual(next.generation, generation)
  assert.equal(next.isCurrent(generation), false)
})

test('#1245 the queue is only accepted while the round opens, and overflow names the dropped write once', () => {
  const clock = timerClock()
  const phase = createConnectionPhase({ clock })
  assert.equal(phase.write({ name: 'before' }).outcome, 'refused')
  assert.equal(phase.write({ name: 'before' }).reason, 'not_opening')

  recordToPlay(phase)
  phase.openRound()
  const first = { name: 'first' }
  const second = { name: 'second' }
  const third = { name: 'third' }
  assert.equal(phase.write(first, { max: 2 }).outcome, 'queued')
  assert.equal(phase.write(second, { max: 2 }).outcome, 'queued')
  const overflow = phase.write(third, { max: 2 })
  assert.deepEqual(overflow.dropped, [third], 'the newest write is the one dropped')
  assert.equal(overflow.firstOverflow, true, 'the overflow is logged once')
  const fourth = { name: 'fourth' }
  const overflowAgain = phase.write(fourth, { max: 2 })
  assert.deepEqual(overflowAgain.dropped, [fourth])
  assert.equal(overflowAgain.firstOverflow, false)

  const acknowledged = phase.acknowledge()
  assert.equal(acknowledged.acknowledged, true)
  assert.deepEqual(acknowledged.entries, [first, second])
  assert.equal(acknowledged.dropped, 2)
  assert.equal(phase.phase, P.CONFIGURING)

  // A second acknowledgment is refused, not a second transition.
  const secondAck = phase.acknowledge()
  assert.equal(secondAck.acknowledged, false)
  assert.deepEqual(secondAck.entries, [])
  assert.equal(phase.phase, P.CONFIGURING)
})

test('#1245 a throwing acknowledgment hook suppresses the configuring transition and keeps the queue', () => {
  const seen = []
  const clock = timerClock()
  const phase = createConnectionPhase({ clock, onPhase: change => seen.push(change.event) })
  recordToPlay(phase)
  phase.openRound()
  const entry = { name: 'held' }
  phase.write(entry)
  assert.throws(() => phase.acknowledge({
    beforeTransition: () => { throw new Error('state refused') }
  }), /state refused/)
  assert.equal(phase.phase, P.OPENING, 'the acknowledgment transition did not run')
  assert.equal(seen.includes('acknowledge'), false)
  assert.equal(phase.queueLength, 1)
  assert.deepEqual(phase.drainQueue(), [entry], 'the pending write is still the caller\'s to settle')
})

test('#1245 acknowledge runs the writer hook before reporting configuring', () => {
  const order = []
  const clock = timerClock()
  const phase = createConnectionPhase({
    clock,
    onPhase: change => {
      if (change.event === 'acknowledge') order.push(change.from + '->' + change.to)
    }
  })
  recordToPlay(phase)
  phase.openRound()
  assert.equal(phase.acknowledge({ beforeTransition: () => order.push('before') }).acknowledged, true)
  assert.deepEqual(order, ['before', 'opening->configuring'])
})

test('#1245 a write queued from the opening callback stays in the queue until disposal', () => {
  const clock = timerClock()
  const entry = { name: 'from_opening_callback' }
  let phase = null
  let queued = null
  phase = createConnectionPhase({
    clock,
    onPhase: change => {
      if (change.event === 'open_round') queued = phase.write(entry)
    }
  })
  recordToPlay(phase)
  assert.equal(phase.openRound(), true)
  assert.equal(queued.outcome, 'queued', 'the opening callback queued on the round it opened')
  assert.equal(phase.queueLength, 1)
  const closed = phase.dispose()
  assert.deepEqual(closed.queued, [entry], 'disposal returns the callback queued write')
  assert.deepEqual(phase.dispose().queued, [], 'and a second dispose settles nothing again')
})

test('#1245 deferred acknowledgment writes share the round queue and its bound', () => {
  const clock = timerClock()
  const phase = recordToPlay(createConnectionPhase({ clock }))
  phase.openRound()
  const original = { name: 'original' }
  phase.write(original, { max: 2 })
  assert.equal(phase.acknowledge().acknowledged, true)
  const deferred = { name: 'deferred' }
  assert.equal(phase.defer(deferred, { max: 2 }).outcome, 'queued')
  const overflow = { name: 'overflow' }
  const rejected = phase.defer(overflow, { max: 2 })
  assert.deepEqual(rejected.dropped, [overflow], 'a deferred write is subject to the same bound')
  assert.equal(phase.queueLength, 2)
  assert.equal(phase.shiftQueue(), original, 'queued frames come out before deferred writes')
  assert.equal(phase.shiftQueue(), deferred)
  assert.equal(phase.shiftQueue(), null)
  phase.dispose()
  assert.equal(phase.defer({ name: 'late' }).outcome, 'refused')
})

test('#1245 draining the queue without disposing leaves the phase and timers open', () => {
  const clock = timerClock()
  const phase = recordToPlay(createConnectionPhase({ clock }))
  phase.openRound()
  const entry = { name: 'held' }
  phase.write(entry, { max: 4 })
  let fired = 0
  phase.armDeadline(100, () => { fired++ })
  assert.deepEqual(phase.drainQueue(), [entry])
  assert.equal(phase.queueLength, 0)
  assert.equal(phase.phase, P.OPENING)
  assert.equal(phase.deadlineArmed, true)
  // The drained round refuses later writes and acknowledges nothing.
  const late = phase.write({ name: 'late' })
  assert.deepEqual({ outcome: late.outcome, reason: late.reason },
    { outcome: 'refused', reason: 'disposed' })
  assert.equal(phase.acknowledge().acknowledged, false)
  clock.tick(100)
  assert.equal(fired, 1)
})

test('#1245 beginEnding is once per connection and blocks a new round', () => {
  const clock = timerClock()
  const phase = recordToPlay(createConnectionPhase({ clock }))
  assert.equal(phase.canOpenRound, true)
  assert.equal(phase.beginEnding(), true)
  assert.equal(phase.ending, true)
  assert.equal(phase.canOpenRound, false)
  assert.equal(phase.beginEnding(), false, 'a second body end is a no-op')
  assert.equal(phase.openRound(), false, 'an ended connection opens no new round')
})

test('#1245 abort returns to play from configuring or awaiting finish, and no illegal edge transitions', () => {
  const clock = timerClock()
  const configuring = createConnectionPhase({ clock })
  assert.equal(configuring.abortRound(), true)
  assert.equal(configuring.phase, P.PLAY)

  const awaiting = createConnectionPhase({ clock })
  awaiting.finishWritten()
  assert.equal(awaiting.phase, P.AWAITING_FINISH)
  assert.equal(awaiting.abortRound(), true)
  assert.equal(awaiting.phase, P.PLAY)

  const opening = recordToPlay(createConnectionPhase({ clock }))
  opening.openRound()
  assert.equal(opening.abortRound(), false, 'a round with a queue is not aborted in silence')
  assert.throws(() => opening.servePicker(), /cannot serve_picker from opening/)
  assert.equal(opening.phase, P.OPENING)

  const picker = createConnectionPhase({ clock })
  picker.servePicker()
  assert.equal(picker.servePicker(), false, 'a second serve_picker is a no-op')
  assert.equal(picker.finishWritten(), false, 'a picker has no finish to send')
})
