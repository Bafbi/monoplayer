// Negative fixture for #1242: destructuring a plain symbol from a namespace is refused.
import * as front from '../../../../src/legs/live-front.js'

export function send (client, buffer) {
  let send
  ({ emitCheckedRaw: send } = front)
  return send({ client, buffer, meta: { state: 'play', name: 'keep_alive' } })
}
