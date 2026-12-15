// Negative fixture for #1242: destructuring a method from a resolved origin is refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function take (holder) {
  const board = makeBoard()
  let claim
  ({ claim } = board)
  return claim(holder)
}
