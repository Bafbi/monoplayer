// Negative fixture for #1242: destructuring a namespace import still reaches the operation.
import * as front from '../../../../src/legs/live-front.js'
import * as claims from '../../../../src/core/claims.js'

export function send (client, buffer) {
  const { emitCheckedRaw: writeThrough } = front
  return writeThrough({ client, buffer, meta: { state: 'play', name: 'keep_alive' } })
}

export function take (body, holder) {
  const { createClaims } = claims
  const board = createClaims()
  return board.claim({ body, holder })
}
