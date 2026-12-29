// Negative fixture for #1242: an unapproved helper cannot hold a carrier handle.
import { createMonoplayer } from '../../../../src/service/monoplayer.js'

function unwrap (options) {
  return options.core
}

export function move (options, target) {
  const core = createMonoplayer(options)
  return unwrap({ core, extra: true }).move.begin(target)
}
