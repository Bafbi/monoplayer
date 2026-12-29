// Negative fixture for #1242: a factory result passed as a call argument is refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function take (holder) {
  return Object.assign(makeBoard(), {}).claim(holder)
}
