// Negative fixture for #1242: unknown computed access on a carrier handle fails closed.
import { createMonoplayer } from '../../../../src/service/monoplayer.js'

export function move (options, target) {
  const core = createMonoplayer(options)
  const key = options.key
  return core[key].begin(target)
}
