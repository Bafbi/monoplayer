// Negative fixture for #1242: an owner file cannot export a guarded factory through a namespace import.
import * as claims from '../core/claims.js'
export const makeBoard = claims.createClaims
