// #1245: one phase record per front connection. It owns the phase, the pending
// write queue, the deadline timer and the keep-alive timer. Callers read the
// phase and ask this record to change it instead of copying booleans.
//
// CONNECTION_PHASES names the phases. CONNECTION_TRANSITIONS holds the legal
// edges, and transition() is the one reducer that reads it. An unknown event or
// an illegal edge throws.
//
// dispose() is idempotent. It closes the phase once, clears both timers and
// drains the queue for the caller to refuse. The record owns no sockets, log or
// real timers. The caller injects a clock, and this record ignores a timer
// callback after disposal.
//
// A generation number identifies one connection's record. An asynchronous result
// carries the generation it started under and asks isCurrent() before it acts.
// A closed generation therefore cannot reach the next connection.
import { WRITE_OUTCOMES } from './channels.js'

export const CONNECTION_PHASES = Object.freeze({
  PICKER: 'picker',
  OPENING: 'opening',
  CONFIGURING: 'configuring',
  AWAITING_FINISH: 'awaiting_finish',
  PLAY: 'play',
  CLOSED: 'closed'
})

const P = CONNECTION_PHASES

// Event -> from -> to. One reducer reads this table, and the tests read it too.
export const CONNECTION_TRANSITIONS = Object.freeze({
  serve_picker: Object.freeze({ [P.CONFIGURING]: P.PICKER }),
  leave_picker: Object.freeze({ [P.PICKER]: P.CONFIGURING }),
  open_round: Object.freeze({ [P.PLAY]: P.OPENING }),
  acknowledge: Object.freeze({ [P.OPENING]: P.CONFIGURING }),
  abort: Object.freeze({
    [P.CONFIGURING]: P.PLAY,
    [P.AWAITING_FINISH]: P.PLAY
  }),
  finish: Object.freeze({ [P.CONFIGURING]: P.AWAITING_FINISH }),
  play: Object.freeze({ [P.AWAITING_FINISH]: P.PLAY }),
  close: Object.freeze({
    [P.PICKER]: P.CLOSED,
    [P.OPENING]: P.CLOSED,
    [P.CONFIGURING]: P.CLOSED,
    [P.AWAITING_FINISH]: P.CLOSED,
    [P.PLAY]: P.CLOSED
  })
})

// One number per record in this process, so an old generation number never
// matches a later connection's record.
let nextGeneration = 0

const inertClock = Object.freeze({
  setTimeout: () => null,
  clearTimeout: () => {},
  setInterval: () => null,
  clearInterval: () => {}
})

export function createConnectionPhase ({
  clock = inertClock,
  onPhase = null
} = {}) {
  if (typeof clock?.setTimeout !== 'function' || typeof clock?.clearTimeout !== 'function' ||
      typeof clock?.setInterval !== 'function' || typeof clock?.clearInterval !== 'function') {
    throw new TypeError('clock must provide setTimeout, clearTimeout, setInterval and clearInterval')
  }
  if (onPhase !== null && typeof onPhase !== 'function') {
    throw new TypeError('onPhase must be null or a function')
  }

  const generation = ++nextGeneration
  let phase = P.CONFIGURING
  let roundKind = 'connection'
  let ending = false
  let queue = []
  let queueClosed = false
  let overflowDropped = 0
  let overflowLogged = false
  let deadlineHandle = null
  let keepAliveHandle = null

  function transition (event) {
    const edges = CONNECTION_TRANSITIONS[event]
    if (edges === undefined) {
      throw new TypeError('unknown connection transition ' + JSON.stringify(event))
    }
    const to = edges[phase]
    if (to === undefined) {
      throw new TypeError('cannot ' + event + ' from ' + phase)
    }
    const from = phase
    phase = to
    onPhase?.({ from, to, event, generation })
    return { transitioned: true, from, to, event }
  }

  function servePicker () {
    if (phase === P.PICKER) return false
    transition('serve_picker')
    return true
  }

  function leavePicker () {
    if (phase !== P.PICKER) return false
    transition('leave_picker')
    return true
  }

  function openRound () {
    if (!canOpenRound()) return false
    // Reset the round state before the transition callback runs: the opening
    // callback can submit a write, and it belongs to this round's queue.
    roundKind = 'reconfiguration'
    queue = []
    queueClosed = false
    overflowDropped = 0
    overflowLogged = false
    transition('open_round')
    return true
  }

  function acknowledge ({ beforeTransition = null } = {}) {
    if (phase !== P.OPENING || queueClosed) {
      return { acknowledged: false, entries: [], dropped: 0 }
    }
    if (beforeTransition !== null && typeof beforeTransition !== 'function') {
      throw new TypeError('beforeTransition must be null or a function')
    }
    // The writer switches its state before the transition reports configuring to
    // the callback, so a frame chosen inside that callback sees the new state. A
    // throw here suppresses the transition. The queue stays under this record
    // until the caller shifts each entry and settles it.
    beforeTransition?.()
    transition('acknowledge')
    return { acknowledged: true, entries: [...queue], dropped: overflowDropped }
  }

  function abortRound () {
    if (phase !== P.CONFIGURING && phase !== P.AWAITING_FINISH) return false
    transition('abort')
    return true
  }

  function finishWritten () {
    if (phase !== P.CONFIGURING) return false
    transition('finish')
    return true
  }

  function enterPlay () {
    if (phase === P.PLAY) return false
    if (phase !== P.AWAITING_FINISH) return false
    transition('play')
    return true
  }

  // Queue one configuration frame under one bound. An overflow drops the
  // newest entry and returns it. The caller settles that entry once.
  // firstOverflow marks the first overflow of the round for its log line.
  function enqueue (entry, { max = Infinity } = {}) {
    queue.push(entry)
    const dropped = []
    while (queue.length > max) {
      dropped.push(queue.pop())
      overflowDropped++
    }
    let firstOverflow = false
    if (dropped.length > 0 && !overflowLogged) {
      overflowLogged = true
      firstOverflow = true
    }
    return {
      outcome: WRITE_OUTCOMES.QUEUED,
      reason: null,
      dropped,
      firstOverflow
    }
  }

  function write (entry, { max = Infinity } = {}) {
    if (phase === P.CLOSED || queueClosed) {
      return {
        outcome: WRITE_OUTCOMES.REFUSED,
        reason: 'disposed',
        dropped: [],
        firstOverflow: false
      }
    }
    if (phase !== P.OPENING) {
      return {
        outcome: WRITE_OUTCOMES.REFUSED,
        reason: 'not_opening',
        dropped: [],
        firstOverflow: false
      }
    }
    return enqueue(entry, { max })
  }

  // A write from the acknowledgment callback belongs to the same round queue,
  // behind the frames queued while the round opened.
  function defer (entry, { max = Infinity } = {}) {
    if (phase === P.CLOSED || queueClosed) {
      return {
        outcome: WRITE_OUTCOMES.REFUSED,
        reason: 'disposed',
        dropped: [],
        firstOverflow: false
      }
    }
    if (phase !== P.CONFIGURING) {
      return {
        outcome: WRITE_OUTCOMES.REFUSED,
        reason: 'not_configuring',
        dropped: [],
        firstOverflow: false
      }
    }
    return enqueue(entry, { max })
  }

  // Remove one queued entry for the caller to flush and settle. The rest stay
  // under the record, so disposal during a flush cancels them.
  function shiftQueue () {
    if (queue.length === 0) return null
    return queue.shift()
  }

  // The caller is ending the connection's body. The phase stays open until the
  // socket's own end. Every queued write comes back to settle as disposed.
  function drainQueue () {
    const entries = queue
    queue = []
    queueClosed = true
    return entries
  }

  // The body ended and asked its connections to close. One end call per
  // connection; the next socket end disposes the phase.
  function beginEnding () {
    if (ending || phase === P.CLOSED) return false
    ending = true
    return true
  }

  function canOpenRound () {
    return phase === P.PLAY && !ending
  }

  function clearDeadline () {
    if (deadlineHandle === null) return false
    clock.clearTimeout(deadlineHandle)
    deadlineHandle = null
    return true
  }

  function armDeadline (ms, onFire) {
    if (phase === P.CLOSED) return false
    if (!Number.isInteger(ms) || ms < 1) {
      throw new TypeError('deadline ms must be a positive integer, got ' + JSON.stringify(ms))
    }
    if (typeof onFire !== 'function') throw new TypeError('onFire must be a function')
    clearDeadline()
    const handle = clock.setTimeout(() => {
      deadlineHandle = null
      if (phase === P.CLOSED) return
      onFire()
    }, ms)
    handle?.unref?.()
    deadlineHandle = handle
    return true
  }

  function clearKeepAlive () {
    if (keepAliveHandle === null) return false
    clock.clearInterval(keepAliveHandle)
    keepAliveHandle = null
    return true
  }

  function armKeepAlive (ms, onTick) {
    if (phase === P.CLOSED) return false
    if (!Number.isInteger(ms) || ms < 1) {
      throw new TypeError('keep-alive ms must be a positive integer, got ' + JSON.stringify(ms))
    }
    if (typeof onTick !== 'function') throw new TypeError('onTick must be a function')
    clearKeepAlive()
    const handle = clock.setInterval(() => {
      if (phase === P.CLOSED) return
      onTick()
    }, ms)
    handle?.unref?.()
    keepAliveHandle = handle
    return true
  }

  // Close the connection once. Timers are cancelled, the queue comes back for
  // the caller to settle as refused, and a second call does nothing.
  function dispose () {
    if (phase === P.CLOSED) {
      return { disposed: false, from: P.CLOSED, to: P.CLOSED, queued: [], generation }
    }
    clearDeadline()
    clearKeepAlive()
    const from = phase
    transition('close')
    const queued = drainQueue()
    return { disposed: true, from, to: P.CLOSED, queued, generation }
  }

  function isCurrent (token) {
    return phase !== P.CLOSED && token === generation
  }

  return {
    servePicker,
    leavePicker,
    openRound,
    acknowledge,
    abortRound,
    finishWritten,
    enterPlay,
    write,
    defer,
    shiftQueue,
    drainQueue,
    beginEnding,
    armDeadline,
    clearDeadline,
    armKeepAlive,
    clearKeepAlive,
    dispose,
    isCurrent,
    get phase () { return phase },
    get generation () { return generation },
    get afterFinish () {
      return phase === P.AWAITING_FINISH || phase === P.PLAY
    },
    get awaitingReconfigurationFinish () {
      return phase === P.AWAITING_FINISH && roundKind === 'reconfiguration'
    },
    get canOpenRound () { return canOpenRound() },
    get ending () { return ending },
    get closed () { return phase === P.CLOSED },
    get picker () { return phase === P.PICKER },
    get opening () { return phase === P.OPENING },
    get awaitingFinish () { return phase === P.AWAITING_FINISH },
    get queueLength () { return queue.length },
    get deadlineArmed () { return deadlineHandle !== null },
    get keepAliveArmed () { return keepAliveHandle !== null }
  }
}
