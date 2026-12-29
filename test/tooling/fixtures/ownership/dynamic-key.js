// Negative fixture for #1242: a named key constant still resolves to a claim method mutation.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function replace (handler) {
  const board = makeBoard()
  const key = 'claim'
  Reflect.set(board, key, handler)
  Object.defineProperty(board, key, { value: handler })
  return board
}
