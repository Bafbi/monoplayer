// Negative fixture for #1242: a later assignment still resolves to the origin or alias.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'
import { emitCheckedRaw } from '../../../../src/legs/live-front.js'

export function release (holder) {
  let board
  board = makeBoard()
  return board.release(holder)
}

export function send (client, buffer) {
  let writeThrough
  writeThrough = emitCheckedRaw
  return writeThrough({ client, buffer, meta: { state: 'play', name: 'keep_alive' } })
}
