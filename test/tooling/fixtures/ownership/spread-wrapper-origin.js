// Negative fixture for #1242: a spread wrapper holding an existing origin is refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function take (holder) {
  const board = makeBoard()
  const box = { ...{ board } }
  return box.board.claim(holder)
}
