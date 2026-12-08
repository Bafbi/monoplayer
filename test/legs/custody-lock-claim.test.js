// #1120: the word a refused dial carries when the custody writer lock is held. It is not
// "the server did not answer": the lock is this lane's own account, and the front leg
// turns the word into a sentence that says the lane is coming up. The outage's player was
// told a working server had failed.
//
// Seam: `connect()`, which asks custody before it opens a socket, against a lock this
// test holds in a temp directory. No socket, no auth, no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { tempRoot } from '../support/temp.js'
import { createWriterLock, CUSTODY_LOCK_HELD, custodyRefusalOf } from '../../src/custody/cache.js'
import { createLiveBackendLeg } from '../../src/legs/live-backend.js'

test('#1120 a held writer lock refuses the dial with a word of its own', async () => {
  const dir = tempRoot('legs-custody-lock-')
  const held = createWriterLock({ dir })
  const taken = held.acquire()
  assert.equal(taken.ok, true)

  const leg = createLiveBackendLeg({ host: '127.0.0.1', port: 25565, accountDir: dir, account: 'puppet' })
  let error = null
  try { await leg.connect() } catch (thrown) { error = thrown }
  assert.ok(error !== null, 'a held custody lock refuses the dial')
  assert.equal(error.code, CUSTODY_LOCK_HELD)

  const refusal = custodyRefusalOf(error)
  assert.equal(refusal.reason, 'writer_lock_held')
  assert.equal(refusal.pid, taken.holder.pid)
  assert.equal(refusal.acquiredAt, taken.holder.acquiredAt)

  // A dial that failed for any other reason keeps its own word, so nothing else turns
  // into a sentence about a lane starting up.
  assert.equal(custodyRefusalOf(Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' })), null)
  assert.equal(custodyRefusalOf(null), null)
  held.release()
})
