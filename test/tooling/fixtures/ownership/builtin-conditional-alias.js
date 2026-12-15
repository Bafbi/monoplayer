// Negative fixture for #1242: a conditional built-in method alias still fails closed.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function mutate (condition, other, handler) {
  const board = makeBoard()
  const set = condition ? Reflect.set : other
  set(board, 'claim', handler)
  const assign = condition ? Object.assign : other
  assign(board, { claim: handler })
  return board
}
