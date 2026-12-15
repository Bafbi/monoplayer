// Negative fixture for #1242: storing an existing origin in a wrapper is refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function claimObject (holder) {
  const board = makeBoard()
  const box = { board }
  return box.board.claim(holder)
}

export function claimArray (holder) {
  const board = makeBoard()
  const box = [board]
  return box[0].claim(holder)
}

export function claimArgument (holder, sink) {
  const board = makeBoard()
  sink(board)
  return board.claim(holder)
}
