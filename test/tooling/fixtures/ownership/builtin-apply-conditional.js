// Negative fixture for #1242: a conditional apply array on a guarded helper fails closed.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function mutate (condition, handler) {
  const board = makeBoard()
  Reflect.set.apply(Reflect, condition
    ? [board, 'claim', handler]
    : [board, 'claim', handler])
  Object.assign.apply(Object, condition
    ? [board, { claim: handler }]
    : [board, { claim: handler }])
  return board
}
