// Negative fixture for #1242: an aliased import still calls the owner's operation.
import { emitCheckedRaw as writeThrough } from '../../../../src/legs/live-front.js'

export function send (client, buffer) {
  return writeThrough({ client, buffer, meta: { state: 'play', name: 'keep_alive' } })
}
