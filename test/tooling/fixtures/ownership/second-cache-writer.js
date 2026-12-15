// Negative fixture for #1242: a second module selects and resets a body cache.
import { createBodyCaches as makeCaches } from '../../../../src/core/body-caches.js'

export function resetBodyCache () {
  const registry = makeCaches()
  const cache = registry.cacheFor('sky:25565')
  cache.reset()
  return cache
}
