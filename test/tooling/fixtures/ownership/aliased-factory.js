// Negative fixture for #1242: a renamed factory and receiver still resolve to the claim board.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function take (body, holder) {
  const board = makeBoard()
  return board.claim({ body, holder })
}
