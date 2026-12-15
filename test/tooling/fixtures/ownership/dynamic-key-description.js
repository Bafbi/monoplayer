// Clean fixture for #1242: a named non-method key is not a claim or release mutation.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function annotate (value) {
  const board = makeBoard()
  const key = 'description'
  Reflect.set(board, key, value)
  Object.defineProperty(board, key, { value })
  return board
}
