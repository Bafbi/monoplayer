// Clean fixture for #1242: a local Object binding is not the built-in Object.assign.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

const Object = { assign: (target, source) => ({ ...target, ...source }) }

export function annotate () {
  const board = makeBoard()
  Object.assign(board, { claim: 'not a method' })
  return board
}
