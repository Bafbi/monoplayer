// Negative fixture for #1242: a second module replaces the claim board's methods.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function replace (handler) {
  const board = makeBoard()
  board.claim = handler
  board.release = handler
  return board
}
