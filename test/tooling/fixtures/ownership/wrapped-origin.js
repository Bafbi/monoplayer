// Negative fixture for #1242: an origin wrapped in a local object or array still resolves.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'

export function claimDirect (holder) {
  const box = { board: makeBoard() }
  return box.board.claim(holder)
}

export function claimNested (holder) {
  const box = { inner: { board: makeBoard() } }
  return box.inner.board.claim(holder)
}

export function claimArray (holder) {
  const box = [makeBoard()]
  return box[0].claim(holder)
}

export function claimDestructured (holder) {
  const box = { board: makeBoard() }
  const { board } = box
  return board.claim(holder)
}
