// Negative fixture for #1242: an unresolved projection from a wrapper holding an origin fails closed.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function claimDynamic (holder, key) {
  const box = { board: makeBoard() }
  return box[key].claim(holder)
}

export function takeDynamic (holder, key) {
  const box = { board: makeBoard() }
  const { [key]: take } = box
  return take(holder)
}
