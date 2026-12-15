// Negative fixture for #1242: spread arguments to guarded built-ins fail closed.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function mutate (handler) {
  const board = makeBoard()
  Reflect.set(...[board, 'claim', handler])
  Reflect.set.apply(Reflect, [board, ...['claim', handler]])
  Object.assign(...[board, { claim: handler }])
  return board
}
