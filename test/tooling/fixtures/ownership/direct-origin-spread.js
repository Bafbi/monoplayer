// Negative fixture for #1242: spreading an origin binding directly is refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function take (holder) {
  const board = makeBoard()
  const copy = { ...board }
  return copy.claim(holder)
}
