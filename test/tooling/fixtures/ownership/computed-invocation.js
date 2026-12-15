// Negative fixture for #1242: computed helper and factory invocation references are refused.
import { createClaims } from '../../../../src/core/claims.js'

const key = 'call'

export function mutate (handler) {
  const board = createClaims()
  return Reflect.set[key](Reflect, board, 'claim', handler)
}

export function factory (holder) {
  return createClaims[key](null).claim(holder)
}
