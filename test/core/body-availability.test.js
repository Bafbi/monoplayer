// #1015: the body a lane is serving, and whether a claim may dial another one. The
// decision is the core's because it is the one place the dial and the sentence both read
// it; the facts it composes are the composition root's.
//
// The ticket's live evidence is a lane that refused every other server for eighteen
// minutes after a body it named was gone, and no test could see it: the refusal was a
// local variable read twice.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { bodyAvailability } from '../../src/core/body-availability.js'

// The rule the incident broke: the lane holds a body a claim is in, a body it no longer
// has holds nothing, and the body a dial is in flight for is held too.
test('#1015 a held body refuses another claim, and names the body that holds the lane', () => {
  const busy = bodyAvailability({
    body: 'funblocks.fr_25565',
    served: 'play2.excalia.fr_25565',
    claimed: true,
    state: 'warm'
  })
  assert.deepEqual(busy, {
    available: false,
    reason: 'one_body',
    held: 'play2.excalia.fr_25565',
    takeOver: false
  }, 'the refusal names the body the lane is serving, so the sentence can name it too')

  // A dial in flight holds the body it names: the second click on a body still coming up
  // is one landing, which the dial path answers, and a click on another body while the
  // first is dialling is the same limit.
  assert.deepEqual(bodyAvailability({
    body: 'funblocks.fr_25565',
    served: 'play2.excalia.fr_25565',
    claimed: true,
    state: 'boot'
  }), { available: false, reason: 'one_body', held: 'play2.excalia.fr_25565', takeOver: false })

  // The same body is not a second body.
  assert.deepEqual(bodyAvailability({
    body: 'play2.excalia.fr_25565',
    served: 'play2.excalia.fr_25565',
    claimed: true,
    state: 'warm'
  }), { available: true, reason: null, held: 'play2.excalia.fr_25565', takeOver: false })
})

// A disconnect that was requested left the lane naming a body the session no longer had,
// so every other server was refused for 18 minutes. A body the session has let go of
// refuses nothing.
test('#1015 a body the session no longer holds refuses nothing', () => {
  for (const state of ['down', 'failed']) {
    assert.deepEqual(bodyAvailability({
      body: 'funblocks.fr_25565',
      served: 'play2.excalia.fr_25565',
      claimed: true,
      state
    }), { available: true, reason: null, held: null, takeOver: false }, state + ' holds no body')
  }
  // A lane whose body is not dialled yet is a body it holds, and the body asked for is
  // that body: boot is not a state that lets the body go.
  assert.deepEqual(bodyAvailability({
    body: 'play2.excalia.fr_25565',
    served: 'play2.excalia.fr_25565',
    claimed: true,
    state: 'boot'
  }), { available: true, reason: null, held: 'play2.excalia.fr_25565', takeOver: false })
  // And a lane that has dialled nothing and holds nothing has nothing to refuse.
  assert.deepEqual(bodyAvailability({ body: 'play2.excalia.fr_25565', state: 'boot' }),
    { available: true, reason: null, held: null, takeOver: false }, 'a cold lane picks the body it is asked for')
})

// #1063: the owner's report. The lane followed a server-driven transfer, so it is on
// another server's body and nobody claims it. A claim for the server the player asked for
// was answered "available" and then refused by the session's own state, so the two answers
// disagreed and no click could get back in.
//
// The fact the answer was never told is whether a claim holds the body the lane is on. A
// body nobody claims is a body the lane can give up: ending it takes no client's world
// away, which is the same invariant the session refuses a client's body by (#261).
test('#1063 a body the lane is on and nobody claims refuses nothing, and says the claim must take the lane', () => {
  assert.deepEqual(bodyAvailability({
    body: 'play2.excalia.fr_25565',
    served: 'sky-2.excalia.fr_25565',
    claimed: false,
    state: 'warm'
  }), {
    available: true,
    reason: null,
    held: null,
    takeOver: true
  }, 'an unclaimed body holds nothing, and the lane ends it to dial the one asked for')

  // A body a claim holds is a body the lane cannot give up, so the refusal stands and
  // names it.
  assert.deepEqual(bodyAvailability({
    body: 'play2.excalia.fr_25565',
    served: 'sky-2.excalia.fr_25565',
    claimed: true,
    state: 'warm'
  }), {
    available: false,
    reason: 'one_body',
    held: 'sky-2.excalia.fr_25565',
    takeOver: false
  }, 'a claimed body still holds the lane')

  // A body somebody watches is a body the lane is not free to take away, even with no
  // claim on it: the watcher is standing in it.
  assert.deepEqual(bodyAvailability({
    body: 'play2.excalia.fr_25565',
    served: 'sky-2.excalia.fr_25565',
    claimed: false,
    watched: true,
    state: 'warm'
  }), {
    available: false,
    reason: 'one_body',
    held: 'sky-2.excalia.fr_25565',
    takeOver: false
  }, 'a watched body holds the lane')

  // A lane that has let its body go has nothing to end, so nothing to take over.
  assert.deepEqual(bodyAvailability({
    body: 'play2.excalia.fr_25565',
    served: 'sky-2.excalia.fr_25565',
    claimed: false,
    state: 'down'
  }), { available: true, reason: null, held: null, takeOver: false })
})
