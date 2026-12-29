// Negative fixture for #1242: aliased Object and Reflect receivers are refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function mutate (handler) {
  const board = makeBoard()
  const R = Reflect
  R.set(board, 'claim', handler)
  const O = Object
  O.assign(board, { claim: handler })
  O.defineProperty(board, 'claim', { value: handler })
  const set = R.set
  set(board, 'claim', handler)
  return board
}
