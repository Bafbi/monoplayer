// Negative fixture for #1242: the service handle exposes the owned bodies, caches and coordinator.
import { createMonoplayer } from '../../../../src/service/monoplayer.js'

export function handles (options) {
  const core = createMonoplayer(options)
  core.cache.reset()
  core.bodies.cacheFor('sky:25565')
  core.move.begin({ target: { host: '127.0.0.1', port: 25565 } })
  return core
}
