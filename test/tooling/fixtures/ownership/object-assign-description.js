// Clean fixture for #1242: Object.assign of an unlisted key is not a listed operation mutation.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function annotate () {
  const board = makeBoard()
  Object.assign(board, { description: 'test' })
  return board
}
