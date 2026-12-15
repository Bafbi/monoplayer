// Negative fixture for #1242: storing a plain operation symbol in a wrapper is a finding.
import { emitCheckedRaw } from '../../../../src/legs/live-front.js'
import * as front from '../../../../src/legs/live-front.js'

const meta = { state: 'play', name: 'keep_alive' }

export function sendDirect (client, buffer) {
  const box = { send: emitCheckedRaw }
  return box.send({ client, buffer, meta })
}

export function assignLater (client, buffer) {
  const box = {}
  box.send = emitCheckedRaw
  return box.send({ client, buffer, meta })
}

export function sendNamespace (client, buffer) {
  const box = [front.emitCheckedRaw]
  return box[0]({ client, buffer, meta })
}
