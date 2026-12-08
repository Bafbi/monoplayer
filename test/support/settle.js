// One poll-and-throw wait, shared by every legs case that reads a socket's
// effect from the fake leg's recorded frames (#1065). Twelve files carried a
// copy of this loop, and the copies drifted: one polled every 5 ms, the rest
// every 20 ms, which is a difference no case meant to state.
//
// The timeout stays a caller's parameter. A ten-second default fails a hang well
// inside one gate cycle, and the work in these files takes seconds, so a box
// running several agents keeps its headroom. A file that waits on a real socket's
// handshake passes its own budget at the call site.
//
// Not a test file: `mise run test` runs `test/*/*.test.js`, so nothing here runs
// on its own.
const POLL_MS = 20

// Resolve once `read()` answers true, and throw naming `label` when it has not
// within `timeoutMs`. The label is the case's own words for what it waited for,
// because a bare "timed out" names the wait and not the thing that never arrived.
export async function settleUntil (read, label, timeoutMs = 10_000) {
  const started = Date.now()
  while (!read()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for ' + label)
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
}
