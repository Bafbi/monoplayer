// Negative fixture for #1242: an immediate wrapper projection resolves to its origin or operation.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'
import { emitCheckedRaw } from '../../../../src/legs/live-front.js'

export function take (holder) {
  return ({ board: makeBoard() }).board.claim(holder)
}

export function send (client, buffer) {
  return ({ send: emitCheckedRaw }).send({
    client,
    buffer,
    meta: { state: 'play', name: 'keep_alive' }
  })
}
