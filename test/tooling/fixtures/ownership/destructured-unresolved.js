// Negative fixture for #1242: an unresolved destructuring projection from a known receiver fails closed.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'
import * as front from '../../../../src/legs/live-front.js'

export function take (holder, key) {
  const board = makeBoard()
  let take
  ;({ [key]: take } = board)
  return take(holder)
}

export function send (client, buffer, key) {
  let send
  ;({ [key]: send } = front)
  return send({ client, buffer, meta: { state: 'play', name: 'keep_alive' } })
}
