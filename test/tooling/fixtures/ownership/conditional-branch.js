// Negative fixture for #1242: a multi-valued origin branch is not narrowed to its first origin.
import { createClaims } from '../../../../src/core/claims.js'
import { createTransfer } from '../../../../src/core/transfer.js'

export function begin (condition, options) {
  return (condition ? createClaims() : createTransfer()).begin(options)
}
