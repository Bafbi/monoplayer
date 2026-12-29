// Negative fixture for #1242: an owned origin does not hide a later origin mutation.
import { createTransfer } from '../core/transfer.js'
import { createClaims } from '../core/claims.js'

export function mutate (condition, key, handler) {
  const target = condition ? createTransfer() : createClaims()
  Reflect.set(target, key, handler)
  return target
}
