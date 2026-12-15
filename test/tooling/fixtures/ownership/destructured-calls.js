// Negative fixture for #1242: destructured origin methods still resolve to their operations.
import { createClaims as makeBoard } from '../../../../src/core/claims.js'
import { createBodyCaches as makeCaches } from '../../../../src/core/body-caches.js'

export function take (body, holder) {
  const { claim } = makeBoard()
  return claim({ body, holder })
}

export function reset () {
  const { reset: clear } = makeCaches().cacheFor('sky:25565')
  clear()
}
