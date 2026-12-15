import { CACHE_FIELDS } from '../core/state-cache.js'

// Small readiness helpers shared by the live CLI and the ladder runner.
export function cacheStatsLine (stats, elapsedMs) {
  const line = {
    elapsedMs,
    warm: stats.warm === true,
    sizes: stats.sizes
  }
  // The cache's own counters, through the same list the heartbeat's `bodies[]` row reads
  // (#1231), so the pod log line and the body's row cannot name different fields.
  for (const field of CACHE_FIELDS) line[field] = stats.metrics[field]
  return line
}

// Wait until the core cache holds the backend configuration frames and the
// join prefix. Warm (chunk_batch_finished observed) is preferred but bounded:
// after maxWarmMs the prefix is declared settled at its current edge, because
// some backends never batch and a growing prefix would eventually evict the
// login frame. The caller owns the forceWarm fallback.
//
// #87: a followed transfer releases a client on this decision, and a cache with
// no terrain cannot back one: the human would land in an empty world and fall.
// `shouldForceWarm` refuses the fallback on the transfer stage, and the live
// caller turns a refusal into a failed dial, so the follow budget (retry, then
// revert to the server the client was restored onto) owns the move. Startup and
// reconnect pass `requireChunks: false`: neither releases a client mid-move, and
// refusing them would leave a lane whose backend streams no chunks unattachable.
//
// #399: the question is whether terrain is still there, not whether any ever
// arrived. `chunkFrames` counts every set the cache accepted and never goes down,
// so a body that cached a chunk and then unloaded it would pass on a counter that
// is telling the truth about a different question. `deliverableChunks` is the
// cache's reading of what its own replay still hands a client, and it is what
// this decision reads.
export function shouldForceWarm (readiness, { requireChunks = true } = {}) {
  if (readiness?.hasConfig !== true || readiness?.hasPrefix !== true) return false
  if (readiness.warm === true) return false
  if (!requireChunks) return true
  // A caller that supplies no reading is refused, not waved through: refusing a
  // release is the only direction that cannot land a client on nothing.
  return Number(readiness.deliverableChunks) > 0
}

// The fallback itself, once a caller has decided the grace ran out and the body
// has terrain to release an attaching player into: pin the join prefix at its
// current edge and tell the session the body is warm. One copy, because the
// order and the marker string must not drift between startup, reconnect, the
// transfer stage, the online rung and a claim.
export const WARM_FALLBACK_MARKER = 'warm_fallback_join_settled'

export function forceWarm ({ cache, session, marker = WARM_FALLBACK_MARKER } = {}) {
  const pinned = cache.forceWarm()
  session.warmComplete({ marker: pinned.forced ? marker : 'chunk_batch_finished' })
  return pinned
}

// The wait between two reads of the cache. A caller may inject the sleep, so a
// test can take the loop's second pass, and the branch that re-polls, with no
// timer (#110), or pass a shorter pollMs for a test rig (#1280). The production
// default is a real 1 s, pinned by test/service/readiness.test.js.
const defaultPollSleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function waitForReady ({
  core, log, maxWarmMs = 60_000, maxTotalMs = 240_000, pollMs = 1000, sleep = defaultPollSleep
}) {
  const startedAt = Date.now()
  let warmMs = null
  for (;;) {
    const stats = core.cache.stats()
    const hasConfig = stats.sizes.config > 0
    const hasPrefix = stats.sizes.prefix > 0
    const elapsed = Date.now() - startedAt
    if (stats.warm && warmMs === null) {
      warmMs = elapsed
      log('warmComplete', { afterMs: warmMs, ...stats.sizes })
    }
    log('cacheStats', cacheStatsLine(stats, elapsed))
    const readyEnough = hasConfig && hasPrefix && ((warmMs !== null) || elapsed >= maxWarmMs)
    if (readyEnough || elapsed >= maxTotalMs) {
      return {
        hasConfig,
        hasPrefix,
        warm: warmMs !== null,
        warmMs,
        elapsedMs: elapsed,
        configFrames: stats.sizes.config,
        prefixFrames: stats.sizes.prefix,
        // Both readings travel: chunkFrames is telemetry ("the target sent
        // terrain at some point"), deliverableChunks is the decision (#399).
        chunkFrames: stats.chunkFrames,
        deliverableChunks: stats.deliverableChunks
      }
    }
    await sleep(pollMs)
  }
}
