// Negative fixture for #1242: a later destructuring assignment resolves to the factory origin.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function release (holder) {
  let board
  ({ board } = { board: makeBoard() })
  return board.release(holder)
}
