// Negative fixture for #1242: hiding a carrier handle in an argument list is refused.
import { createMonoplayer } from '../../../../src/service/monoplayer.js'

export function move (options, target) {
  const core = createMonoplayer(options)
  return Object.values({ core })[0].move.begin(target)
}
