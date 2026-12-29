// Negative fixture for #1242: an alias of a namespace import still reaches the operation and its factory.
import * as front from '../../../../src/legs/live-front.js'
import * as claims from '../../../../src/core/claims.js'

export function send (client, buffer) {
  const alias = front
  return alias.emitCheckedRaw({ client, buffer, meta: { state: 'play', name: 'keep_alive' } })
}

export function take (body, holder) {
  const alias = claims
  const { createClaims } = alias
  const board = createClaims()
  return board.claim({ body, holder })
}
