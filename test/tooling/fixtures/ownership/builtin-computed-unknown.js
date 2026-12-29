// Negative fixture for #1242: an unknown computed key on a guarded built-in fails closed.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function mutate (key, handler) {
  const board = makeBoard()
  Reflect[key](board, 'claim', handler)
  Object[key](board, 'claim', handler)
  Object[key](board, { claim: handler })
  return board
}
