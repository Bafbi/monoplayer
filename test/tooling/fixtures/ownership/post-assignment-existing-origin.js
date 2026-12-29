// Negative fixture for #1242: assigning an existing origin to a property after construction is refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function take (holder) {
  const board = makeBoard()
  const box = {}
  box.board = board
  return box.board.claim(holder)
}
