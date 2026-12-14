// #22/#628: the move coordinator. One record owns the move in flight for both a
// followed transfer and a same-server reconfiguration: origin, target, restore
// point (the pre-move snapshot and pose), deadline, attempt id, kind, phase and
// whether a restore is pending. The session tracks its own state; callers read
// this record and execute its commands instead of keeping parallel booleans.
//
// A followed transfer does not detach the human. The front keeps the client's
// connection, re-enters configuration with the target's configuration, and
// lands the client in the target's play state. The session's own move is
// session.transferStart -> transferComplete, and the cache is reset for the
// target's session as usual.
//
// The piece this module owns is the fallback: the state the client had before
// the move, captured the moment the move starts. If the target fails, that
// snapshot is what the client is restored to, on the same connection, and the
// puppet goes back to the configured backend.
//
// Because the snapshot must outlive the cache reset that clears the old
// session, it is taken here, before anything else in the move runs.
//
// Pure: no timers, no sockets. `session` is src/core/session.js and `cache` is
// src/core/state-cache.js. The composition root drives it; the fake-leg tests
// and the loopback prove the transitions.

export const TRANSFER_KINDS = Object.freeze({
  // A backend `transfer`: the puppet dials the target on a new connection.
  TRANSFER: 'transfer',
  // A backend `start_configuration`: the same connection restarts its
  // configuration phase.
  RECONFIGURE: 'reconfigure'
})

export function createTransfer ({ session, cache } = {}) {
  if (!session || typeof session.transferStart !== 'function') {
    throw new TypeError('createTransfer requires a session')
  }
  if (!cache || typeof cache.snapshot !== 'function' || typeof cache.restore !== 'function') {
    throw new TypeError('createTransfer requires a state cache with snapshot() and restore()')
  }

  // The held record: { snapshot, pose, origin, target, kind, attemptId } while a
  // move is in flight or its restore is still owed. The deadline is kept beside
  // it because the composition root re-arms the timer on every target frame.
  let held = null
  let phase = 'idle' // idle | in_flight | restored
  let deadline = null
  let restorePending = false
  let clientReconfiguring = false
  let clientLeftPlay = false
  let targetLoginReady = false
  let waitingWorld = false
  let attemptSeq = 0

  // Start following a move. A session with no client cannot transfer (there is
  // no connection to keep), and this returns began: false so the caller uses
  // the ordinary backend-down path.
  function begin ({
    target = null,
    kind = TRANSFER_KINDS.TRANSFER,
    reason = 'transfer',
    origin = null,
    attemptId = null
  } = {}) {
    if (phase === 'in_flight') {
      return { began: false, reason: 'already_in_flight', snapshot: held.snapshot, target: held.target }
    }
    const started = session.transferStart({ target, reason })
    if (started.started !== true) return { began: false, reason: 'no_client', state: session.state }
    attemptSeq += 1
    // The pre-transfer snapshot is taken here, before the cache reset the
    // move triggers and before any target frame can enter the cache.
    held = {
      snapshot: cache.snapshot(),
      pose: session.currentPose,
      origin,
      target,
      kind,
      attemptId: attemptId ?? attemptSeq
    }
    phase = 'in_flight'
    deadline = null
    restorePending = false
    clientReconfiguring = false
    clientLeftPlay = false
    targetLoginReady = false
    waitingWorld = false
    return {
      began: true,
      kind,
      target,
      origin,
      attemptId: held.attemptId,
      snapshot: held.snapshot,
      pose: held.pose
    }
  }

  // The target's play login landed and the client is in the target's state.
  function commit ({ reason = 'transfer_complete' } = {}) {
    if (phase !== 'in_flight') return { committed: false, phase }
    const outcome = session.transferComplete({ reason })
    held = null
    phase = 'idle'
    deadline = null
    restorePending = false
    clientReconfiguring = false
    clientLeftPlay = false
    targetLoginReady = false
    waitingWorld = false
    return { ...outcome, committed: outcome.completed === true }
  }

  // The target failed. Put the pre-transfer state back in the cache, restore
  // the pose, and return the session to its attached client. The caller owns
  // the client-facing half (replaying the snapshot onto the connection) and
  // the notice. The client flags stay until that half finishes.
  function fail ({ reason = 'transfer_failed' } = {}) {
    if (phase !== 'in_flight') return { failed: false, phase }
    const restorePoint = held
    const outcome = session.transferFailed({ reason })
    cache.restore(restorePoint.snapshot)
    session.setPose(restorePoint.pose)
    phase = 'restored'
    deadline = null
    restorePending = false
    targetLoginReady = false
    waitingWorld = false
    return {
      failed: outcome.failed === true,
      restored: outcome.restored === true,
      snapshot: restorePoint.snapshot,
      pose: restorePoint.pose,
      origin: restorePoint.origin,
      target: restorePoint.target,
      kind: restorePoint.kind,
      attemptId: restorePoint.attemptId,
      scheduled: outcome.scheduled === true
    }
  }

  // The reconnect that follows a restore starts a fresh backend session: the
  // frames it caches must not append to the snapshot the client was put back
  // on. The caller resets the cache on that dial, and this call makes it once
  // per restore, so a later reconnect does not wipe a warm cache (issue #87).
  function claimRestore () {
    if (phase !== 'restored') return false
    phase = 'idle'
    return true
  }

  // Release the held snapshot and every move-scoped view without changing the
  // session (a second move replaced this one, the client left, or the process
  // is stopping).
  function discard () {
    const dropped = held !== null
    held = null
    if (phase === 'in_flight') phase = 'idle'
    deadline = null
    restorePending = false
    clientReconfiguring = false
    clientLeftPlay = false
    targetLoginReady = false
    waitingWorld = false
    return { dropped }
  }

  // The composition root arms the configuration deadline; the record keeps the
  // deadline value the timer was armed for.
  function setDeadline (at = null) {
    deadline = at
  }

  // The client entered its own configuration round for this move.
  function startClientRound () {
    clientReconfiguring = true
    clientLeftPlay = true
    waitingWorld = false
  }

  // The client answered the configuration finish and is in play again.
  function clientFinishedConfiguration () {
    clientReconfiguring = false
  }

  // A restore round is replaying the pre-move snapshot to the client.
  function startRestoreReplay () {
    restorePending = true
  }

  // The target's play login landed while the move is in flight.
  function markTargetLogin () {
    if (phase === 'in_flight') targetLoginReady = true
  }

  function markWaitingWorld () {
    waitingWorld = true
  }

  const inFlightKind = () => phase === 'in_flight' ? held?.kind ?? null : null

  return {
    begin,
    commit,
    fail,
    claimRestore,
    discard,
    setDeadline,
    startClientRound,
    clientFinishedConfiguration,
    startRestoreReplay,
    markTargetLogin,
    markWaitingWorld,
    get phase () { return phase },
    get inFlight () { return phase === 'in_flight' },
    get restored () { return phase === 'restored' },
    get kind () { return inFlightKind() },
    get target () { return held?.target ?? null },
    get origin () { return held?.origin ?? null },
    get restorePoint () { return held === null ? null : { snapshot: held.snapshot, pose: held.pose } },
    get deadline () { return deadline },
    get attemptId () { return held?.attemptId ?? null },
    get restorePending () { return restorePending },
    get restoring () { return restorePending },
    get clientReconfiguring () { return clientReconfiguring },
    get clientLeftPlay () { return clientLeftPlay },
    get targetLoginReady () { return targetLoginReady },
    get waitingWorld () { return waitingWorld },
    get snapshot () { return held?.snapshot ?? null },
    get pose () { return held?.pose ?? null },
    // The one answer a lane snapshot carries: the move's phase, kind and
    // pending restore, read from this record and nowhere else.
    get view () {
      return { phase, kind: inFlightKind(), restorePending }
    }
  }
}
