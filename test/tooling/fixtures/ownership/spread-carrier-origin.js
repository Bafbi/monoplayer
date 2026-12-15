// Negative fixture for #1242: spreading a carrier handle is refused.
import { createMonoplayer } from '../../../../src/service/monoplayer.js'

export function move (options, target) {
  const core = createMonoplayer(options)
  const copy = { ...core }
  return copy.move.begin(target)
}
