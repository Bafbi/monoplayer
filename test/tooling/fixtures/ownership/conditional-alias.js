// Negative fixture for #1242: conditional operation and factory aliases fail closed.
import { createClaims as makeBoard, createClaims } from '../../../../src/core/claims.js'
import { emitCheckedRaw } from '../../../../src/legs/live-front.js'

export function send (condition, fallback, recipient) {
  const forward = condition ? emitCheckedRaw : fallback
  return forward(recipient)
}

export function directSend (condition, fallback, recipient) {
  return (condition ? emitCheckedRaw : fallback)(recipient)
}

export function take (condition, fallback, holder) {
  const factory = condition ? createClaims : fallback
  const board = factory()
  return board.claim(holder)
}

export function inlineTake (condition, fallback, holder) {
  const board = (condition ? createClaims : fallback)()
  return board.claim(holder)
}

export function inlineOrigin (condition, other, holder) {
  const board = condition ? makeBoard() : other
  return board.claim(holder)
}
