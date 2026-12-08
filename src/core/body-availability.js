// #1015: the body a lane is serving. One backend connection serves one body (#261), so
// a claim asks one question before it dials: is this lane already holding a body it cannot
// give up?
//
// The answer is read from the body the session is on *now*, and from whether a claim holds
// that body. A body the session no longer has is not held: an end on request takes the
// connection away, and a fault nobody claims takes the body down. Reading it from a record
// of the body a claim once named instead is the defect this replaces. The claim outlived
// the body, and the lane refused every other server until the process restarted.
//
// #1063: the body on its own is not the fact that decides. A lane that followed a transfer
// is on a server its claim never named, and a body nobody holds is a body the lane can give
// up. Ending it takes no client's world away, which is the same invariant the session
// refuses a client's body by (#261). So the answer takes what the body's holders say beside
// the body itself, and answers `takeOver` when the lane has to end that body before it dials
// the one asked for. A body somebody holds still holds the lane, because there is a driver or
// a watcher to keep in it.
//
// The facts stay the composition root's: the session owns its state and the root owns the
// body's name and reads the claim board. This module composes them so the dial and the
// sentence answer once, and it is a composer rather than a fourth owner. #629 and #261 give
// the session one body per body it serves, and this decision reads whatever fact they
// introduce. Nothing here writes, dials or logs.
import { STATES } from './session.js'

// The states a session has let its body go in. Every other state holds the body it
// dialled, including `boot` and `reconnecting`: a dial in flight is that body, and a
// reconnect is the retry a claim bought (#261).
const LETS_GO = new Set([STATES.FAILED, STATES.DOWN])

// `served` is the body the lane is on, named the way a claim names a body (src/core/picker.js,
// `pickSlug`). `claimed` says whether a claim holds that same body, and `watched` whether a
// client watches it: the two holders this module can see. A third exists and is not this
// module's to read — the session refuses to give up a body a client stands in, or one a move
// is in flight over — so the caller asks the session and passes its refusal on.
//
// `held` is the body that holds the lane, or null when it holds none. `onBody` says the claim
// names the body this lane is already on. A claim on that body has nothing to take and nothing to
// dial. A followed transfer is the case that matters: a move changes the address a body is on, and
// not the body (#889), so the row the player asked for is the body the lane is in.
//
// `takeOver` says the lane is on another body and must end it before it can dial the one asked
// for. It is true only while the session has that body to give up. `reason` is one word a caller
// branches on and a record carries: a body somebody holds is a body this lane cannot give up, so
// the one asked for cannot be dialled.
//
// A claim whose dial is already in flight for this body is the caller's own case. The caller
// answers it before asking: the claim that dialled that body lands on the dial it already has
// (src/service/monoplayer.js, `waitingOnSameBody`). So `onBody` and `takeOver` are read by a
// caller that has no dial to wait on, and they cannot both be true.
export function bodyAvailability ({ body = null, served = null, claimed = true, watched = false, state = null } = {}) {
  const letsGo = LETS_GO.has(String(state ?? ''))
  const nobodyHolds = claimed === false && watched === false
  const held = letsGo || nobodyHolds ? null : served
  const onBody = !letsGo && served !== null && served === body
  const takeOver = held === null && served !== null && !letsGo && !onBody
  if (held === null || body === null || held === body) return { available: true, reason: null, held, onBody, takeOver }
  return { available: false, reason: 'one_body', held, onBody: false, takeOver: false }
}
