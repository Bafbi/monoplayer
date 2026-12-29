// Negative fixture for #1242: an origin stored into a property after construction is a finding.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function take (holder) {
  const box = {}
  box.board = makeBoard()
  return box.board.claim(holder)
}
