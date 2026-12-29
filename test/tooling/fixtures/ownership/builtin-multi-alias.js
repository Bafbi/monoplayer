// Negative fixture for #1242: a multi-valued built-in alias still fails closed.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function mutate (condition, other, handler) {
  const board = makeBoard()
  let R = Reflect
  if (condition) R = other
  R.set(board, 'claim', handler)
  let O = Object
  if (condition) O = other
  O.assign(board, { claim: handler })
  const T = condition ? Reflect : other
  T.set(board, 'claim', handler)
  return board
}
