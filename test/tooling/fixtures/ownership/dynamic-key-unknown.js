// Negative fixture for #1242: an unknown key fails closed as a potential claim method mutation.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function replace (handler, key) {
  const board = makeBoard()
  Reflect.set(board, key, handler)
  Object.defineProperty(board, key, { value: handler })
  return board
}
