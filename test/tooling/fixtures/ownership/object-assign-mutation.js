// Negative fixture for #1242: Object.assign mutates a body cache's reset method.
import { createBodyCaches as makeCaches } from '../../../../src/core/body-caches.js'

export function replaceReset (handler) {
  const cache = makeCaches().cacheFor('sky:25565')
  Object.assign(cache, { reset: handler })
  return cache
}
