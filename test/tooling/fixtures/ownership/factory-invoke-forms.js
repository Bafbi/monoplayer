// Negative fixture for #1242: .call, .apply and .bind on guarded factories fail closed.
import { createClaims } from '../../../../src/core/claims.js'
import { createBodyCaches } from '../../../../src/core/body-caches.js'
import { createTransfer } from '../../../../src/core/transfer.js'

export function claimsCall (holder) {
  return createClaims.call(null).claim(holder)
}

export function claimsApply (holder) {
  return createClaims.apply(null, []).claim(holder)
}

export function claimsBind (holder) {
  const make = createClaims.bind(null)
  return make().claim(holder)
}

export function cacheCall () {
  return createBodyCaches.call(null).cacheFor('body')
}

export function moveCall (session, cache) {
  return createTransfer.call(null, { session, cache }).begin({
    target: { host: '127.0.0.1', port: 25565 }
  })
}
