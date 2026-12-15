// Negative fixture for #1242: computed member access on an origin or namespace is refused.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'
import { createTransfer as makeMove } from '../../../../src/core/transfer.js'
import * as front from '../../../../src/legs/live-front.js'

export function mutate (holder, handler, key, session, cache) {
  const board = makeBoard()
  board['claim'](handler)
  board[key] = handler
  const move = makeMove({ session, cache })
  move['begin']({ target: { host: '127.0.0.1', port: 25565 } })
  front['emitCheckedRaw']({ client: holder, buffer: handler, meta: { state: 'play', name: 'keep_alive' } })
  return board
}
