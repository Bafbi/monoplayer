// #1015: the body a lane is serving. One backend connection serves one body (#261), so
// a claim asks one question before it dials: is this lane already holding a body it cannot
// give up?
//
// The answer is read from the body the session has a connection or a dial for, and it is
// the body the session is on *now*. A body the session no longer has is not held: an end
// on request takes the connection away, and a fault nobody claims takes the body down.
// Reading it from a record of the body a claim once named instead is the defect this
// replaces. The claim outlived the body, and the lane refused every other server until
// the process restarted.
//
// The facts stay the composition root's: the session owns its state and the root owns the
// two body names. This module composes them so the dial and the sentence answer once, and
// it is a composer rather than a fourth owner. #629 and #261 give the session one body per
// body it serves, and this decision reads whatever fact they introduce. Nothing here
// writes, dials or logs.
import { STATES } from './session.js'

// The states a session has let its body go in. Every other state holds the body it
// dialled, including `boot` and `reconnecting`: a dial in flight is that body, and a
// reconnect is the retry a claim bought (#261).
const LETS_GO = new Set([STATES.FAILED, STATES.DOWN])

// `served` is the body the session is on and `dialled` the body a dial is in flight for,
// both named the way a claim names a body (src/core/picker.js, `pickSlug`). `held` is the
// body that holds the lane, or null when it holds none. `reason` is one word a caller
// branches on and a record carries: the lane holds another body, so the one asked for
// cannot be dialled.
export function bodyAvailability ({ body = null, dialled = null, served = null, state = null } = {}) {
  const held = LETS_GO.has(String(state ?? '')) ? null : (dialled ?? served)
  if (held === null || body === null || held === body) return { available: true, reason: null, held }
  return { available: false, reason: 'one_body', held }
}
