// Negative fixture for #1242: extracting a guarded origin method through an assignment is refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function take (holder) {
  const board = makeBoard()
  let take
  take = board.claim
  return take(holder)
}
