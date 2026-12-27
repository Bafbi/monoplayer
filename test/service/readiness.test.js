// Readiness gates the warm fallback (#87). The cache's chunk count is what
// decides whether a followed transfer may release its client, so the decision
// is pure and tested without sockets or timers.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { shouldForceWarm, waitForReady } from '../../src/service/readiness.js'

const stats = ({ warm = false, chunkFrames = 0, deliverableChunks = 0, config = 2, prefix = 40 } = {}) => ({
  warm,
  chunkFrames,
  deliverableChunks,
  sizes: { config, prefix, chunks: 0 },
  metrics: { framesCached: 42, framesDropped: 0 }
})

const ready = (body) => ({
  hasConfig: true,
  hasPrefix: true,
  warm: false,
  configFrames: 2,
  prefixFrames: 40,
  chunkFrames: 0,
  deliverableChunks: 0,
  ...body
})

test('the warm fallback is refused for a body with no terrain left', () => {
  assert.equal(shouldForceWarm(ready({ deliverableChunks: 0 })), false, 'no terrain, no release')
  assert.equal(shouldForceWarm(ready({ deliverableChunks: 1 })), true)
})

// #399: a body that cached a chunk and then unloaded it passes the arrival count
// and has nothing to release a client onto. The predicate reads the terrain, not
// the arrivals, so the two readings disagree here and the terrain wins.
test('the warm fallback is refused for a body whose only chunk was unloaded', () => {
  const unloaded = ready({ chunkFrames: 1, deliverableChunks: 0 })
  assert.equal(shouldForceWarm(unloaded), false, 'terrain that is gone is not terrain')
  const kept = ready({ chunkFrames: 2, deliverableChunks: 1 })
  assert.equal(shouldForceWarm(kept), true, 'one chunk still there is enough to land on')
})

test('the warm fallback refuses a cache that is not ready at all', () => {
  assert.equal(shouldForceWarm(ready({ hasConfig: false })), false)
  assert.equal(shouldForceWarm(ready({ hasPrefix: false })), false)
  assert.equal(shouldForceWarm(null), false)
  assert.equal(shouldForceWarm(undefined), false)
})

test('an already warm cache needs no fallback', () => {
  assert.equal(shouldForceWarm(ready({ warm: true, chunkFrames: 0 })), false)
})

test('a start-up call may force warm without chunk data, because it releases nobody', () => {
  assert.equal(shouldForceWarm(ready({ deliverableChunks: 0 }), { requireChunks: false }), true)
})

test('waitForReady reports the chunk data the cache holds', async () => {
  const core = { cache: { stats: () => stats({ warm: true, chunkFrames: 0 }) } }
  const outcome = await waitForReady({ core, log: () => {}, maxWarmMs: 1 })
  assert.equal(outcome.warm, true)
  assert.equal(outcome.chunkFrames, 0, 'a warm backend can still have sent no chunk yet')
  assert.equal(shouldForceWarm(outcome), false)

  const withChunks = { cache: { stats: () => stats({ warm: false, chunkFrames: 3, deliverableChunks: 2 }) } }
  // #110: a cold cache with a zero warm budget is settled at once, so this read
  // costs no poll. The re-poll has its own case below.
  const second = await waitForReady({ core: withChunks, log: () => {}, maxWarmMs: 0 })
  assert.equal(second.chunkFrames, 3, 'whatever arrived')
  assert.equal(second.deliverableChunks, 2, 'what is still there')
  assert.equal(shouldForceWarm(second), true)
})

test('the poll loop re-reads the cache until the cache turns warm', async () => {
  // #110: this case carries the re-poll branch, so the calls above answer from a
  // cold cache without sleeping. The wait is injected, so the loop takes its
  // second pass with no timer.
  let polls = 0
  const core = { cache: { stats: () => stats({ warm: polls++ > 0, chunkFrames: 4, deliverableChunks: 4 }) } }
  const events = []
  const sleeps = []
  const outcome = await waitForReady({
    core,
    log: name => events.push(name),
    maxWarmMs: 5000,
    sleep: async ms => { sleeps.push(ms) }
  })
  assert.equal(polls, 2, 'the loop read the cache a second time')
  assert.deepEqual(sleeps, [1000], 'one poll interval between the two reads')
  assert.equal(outcome.warm, true)
  assert.equal(outcome.chunkFrames, 4, 'the second read is what the outcome reports')
  assert.equal(events.filter(name => name === 'cacheStats').length, 2, 'both reads are logged')

  // #1280: a rig may ask for a shorter interval without changing the default above.
  let shortPolls = 0
  const shortCore = { cache: { stats: () => stats({ warm: shortPolls++ > 0, chunkFrames: 4, deliverableChunks: 4 }) } }
  const shortSleeps = []
  await waitForReady({
    core: shortCore,
    log: () => {},
    maxWarmMs: 5000,
    pollMs: 25,
    sleep: async ms => { shortSleeps.push(ms) }
  })
  assert.deepEqual(shortSleeps, [25], 'the injected interval reaches the wait')
})
