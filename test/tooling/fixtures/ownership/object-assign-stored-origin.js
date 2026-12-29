// Negative fixture for #1242: storing an existing origin through Object.assign is refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function take (holder) {
  const board = makeBoard()
  const box = {}
  Object.assign(box, { board })
  return box.board.claim(holder)
}
