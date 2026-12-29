// Negative fixture for #1242: a key reassigned by destructuring cannot stay narrowed to a safe value.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function replace (options, handler) {
  const board = makeBoard()
  let key = 'description'
  ;({ key } = options)
  Reflect.set(board, key, handler)
  Object.defineProperty(board, key, { value: handler })
  return board
}
