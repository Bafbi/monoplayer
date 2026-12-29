// Negative fixture for #1242: computed destructuring resolves when static and fails closed when not.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'
import * as front from '../../../../src/legs/live-front.js'

export function take (holder) {
  const { ['claim']: take } = makeBoard()
  return take(holder)
}

export function send (client, buffer) {
  const { ['emitCheckedRaw']: send } = front
  return send({ client, buffer, meta: { state: 'play', name: 'keep_alive' } })
}

export function dynamicTake (holder, key) {
  const { [key]: take } = makeBoard()
  return take(holder)
}
