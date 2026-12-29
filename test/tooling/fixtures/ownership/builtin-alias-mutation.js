// Negative fixture for #1242: computed and aliased built-in mutation helpers are refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function mutate (handler) {
  const board = makeBoard()
  Reflect['set'](board, 'claim', handler)
  const set = Reflect.set
  set(board, 'claim', handler)
  Object['defineProperty'](board, 'claim', { value: handler })
  const define = Object.defineProperty
  define(board, 'claim', { value: handler })
  Object['assign'](board, { claim: handler })
  const assign = Object.assign
  assign(board, { claim: handler })
  return board
}
