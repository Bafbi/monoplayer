// Negative fixture for #1242: re-exporting a guarded symbol or factory is refused.
export { emitCheckedRaw as send } from '../../../../src/legs/live-front.js'
export { createClaims as makeBoard } from '../../../../src/core/claims.js'
export * from '../../../../src/core/body-caches.js'
