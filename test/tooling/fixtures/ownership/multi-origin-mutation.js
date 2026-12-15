// Negative fixture for #1242: a mutation helper checks every possible origin target.
import { createBodyCaches } from '../../../../src/core/body-caches.js'
import { createClaims } from '../../../../src/core/claims.js'

export function mutate (condition, handler) {
  const registry = createBodyCaches()
  const board = createClaims()
  const target = condition ? registry : board
  Reflect.set(target, 'claim', handler)
  Object.defineProperty(target, 'claim', { value: handler })
  Object.assign(target, { claim: handler })
  return target
}
