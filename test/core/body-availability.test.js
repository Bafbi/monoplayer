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

// The rule the incident broke: the lane holds a body, a body it no longer has holds
// nothing, and the body a dial is in flight for is held too.
test('#1015 a held body refuses another claim, and names the body that holds the lane', () => {
  const busy = bodyAvailability({
    body: 'funblocks.fr_25565',
    dialled: null,
    served: 'play2.excalia.fr_25565',
    state: 'warm'
  })
  assert.deepEqual(busy, {
    available: false,
    reason: 'one_body',
    held: 'play2.excalia.fr_25565'
  }, 'the refusal names the body the lane is serving, so the sentence can name it too')

  // A dial in flight holds the body it names: the second click on a body still coming up
  // is one landing, which the dial path answers, and a click on another body while the
  // first is dialling is the same limit.
  assert.deepEqual(bodyAvailability({
    body: 'funblocks.fr_25565',
    dialled: 'play2.excalia.fr_25565',
    served: null,
    state: 'boot'
  }), { available: false, reason: 'one_body', held: 'play2.excalia.fr_25565' })

  // The same body is not a second body.
  assert.deepEqual(bodyAvailability({
    body: 'play2.excalia.fr_25565',
    dialled: null,
    served: 'play2.excalia.fr_25565',
    state: 'warm'
  }), { available: true, reason: null, held: 'play2.excalia.fr_25565' })
})

// A disconnect that was requested left the lane naming a body the session no longer had,
// so every other server was refused for 18 minutes. A body the session has let go of
// refuses nothing.
test('#1015 a body the session no longer holds refuses nothing', () => {
  for (const state of ['down', 'failed']) {
    assert.deepEqual(bodyAvailability({
      body: 'funblocks.fr_25565',
      dialled: null,
      served: 'play2.excalia.fr_25565',
      state
    }), { available: true, reason: null, held: null }, state + ' holds no body')
  }
  // A lane whose body is not dialled yet is a body it holds, and the body asked for is
  // that body: boot is not a state that lets the body go.
  assert.deepEqual(bodyAvailability({
    body: 'play2.excalia.fr_25565',
    served: 'play2.excalia.fr_25565',
    state: 'boot'
  }), { available: true, reason: null, held: 'play2.excalia.fr_25565' })
  // And a lane that has dialled nothing and holds nothing has nothing to refuse.
  assert.deepEqual(bodyAvailability({ body: 'play2.excalia.fr_25565', state: 'boot' }),
    { available: true, reason: null, held: null }, 'a cold lane picks the body it is asked for')
})
