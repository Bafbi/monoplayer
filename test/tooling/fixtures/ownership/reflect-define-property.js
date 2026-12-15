// Negative fixture for #1242: Reflect.defineProperty mutates an origin and is refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function mutate (handler) {
  const board = makeBoard()
  Reflect.defineProperty(board, 'claim', { value: handler })
  Reflect['defineProperty'](board, 'claim', { value: handler })
  Reflect.defineProperty.call(Reflect, board, 'claim', { value: handler })
  return board
}
