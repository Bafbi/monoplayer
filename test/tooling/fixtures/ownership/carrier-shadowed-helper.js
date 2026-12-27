// Negative fixture for #1242: a nested shadow cannot stand in for an approved carrier helper.
import { createMonoplayer } from './monoplayer.js'

export function run (options, target) {
  function waitForReady (options) {
    return options.core
  }
  const core = createMonoplayer(options)
  return waitForReady({ core, extra: true }).move.begin(target)
}
