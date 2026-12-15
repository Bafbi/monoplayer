// Negative fixture for #1242: an owner file cannot export a guarded factory as a const declaration.
import { createClaims } from '../core/claims.js'
export const makeBoard = createClaims
