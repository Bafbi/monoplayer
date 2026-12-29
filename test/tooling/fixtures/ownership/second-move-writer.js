// Negative fixture for #1242: a second module starts and restores a move through the coordinator.
import { createTransfer as makeMove } from '../../../../src/core/transfer.js'

export function start (session, cache, target) {
  const move = makeMove({ session, cache })
  return move.begin({ target })
}

export function restore (session, cache) {
  const move = makeMove({ session, cache })
  return move.fail({ reason: 'second_writer' })
}
