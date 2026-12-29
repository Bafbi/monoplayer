// Negative fixture for #1242: an owner file cannot locally re-export an imported guarded factory.
import { createClaims } from '../core/claims.js'
export { createClaims as makeBoard }
