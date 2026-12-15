// Negative fixture for #1242: .call, .apply and .bind on guarded built-in helpers fail closed.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function mutate (handler) {
  const board = makeBoard()
  Reflect.set.call(Reflect, board, 'claim', handler)
  Reflect.set.apply(Reflect, [board, 'claim', handler])
  const set = Reflect.set.bind(Reflect)
  set(board, 'claim', handler)
  Object.assign.call(Object, board, { claim: handler })
  Object.assign.apply(Object, [board, { claim: handler }])
  const assign = Object.assign.bind(Object)
  assign(board, { claim: handler })
  Object.defineProperty.call(Object, board, 'claim', { value: handler })
  const bound = Object.defineProperty.bind(Object, board, 'claim', { value: handler })
  bound()
  Reflect.set.bind(Reflect)(board, 'claim', handler)
  return board
}
