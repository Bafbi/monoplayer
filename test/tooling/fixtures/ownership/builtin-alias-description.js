// Negative fixture for #1242: default-deny refuses a guarded built-in alias even for an unlisted key.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function describe (handler) {
  const board = makeBoard()
  const set = Reflect.set
  set(board, 'description', handler)
  const define = Object.defineProperty
  define(board, 'description', { value: handler })
  const assign = Object.assign
  assign(board, { description: handler })
  const R = Reflect
  R.set(board, 'description', handler)
  const O = Object
  O.assign(board, { description: handler })
  return board
}
