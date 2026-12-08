// #1016: where a Minecraft address points, when the host is a name.
//
// The allowed-server list, the picker's row and the claim's body all keep the host the
// operator wrote (#265, #258). A client does not dial that name: it looks up
// `_minecraft._tcp.<host>` and dials the record's target, which is how a hosted server's
// public name can be a web host with no server on 25565. So the rule belongs to the dial,
// and the document is never rewritten to hold an answer: a record that moves needs no edit.
//
// This module is that rule's one home. `src/legs/live-backend.js` asks it at the socket,
// and `src/panel/routes/allowed.js` asks it to answer what a row will dial. Neither keeps
// an answer: a resolution is read where it is used, the way a control file is
// (`src/service/control.js`). The panel is a second process, so it answers from its own
// vantage; a row whose host is a bare service name therefore resolves where the panel runs
// and not where the lane does, and a record that only exists inside the lane's namespace is
// invisible to it. Spell the host as a name both can read.
//
// Three answers, and they are three different facts:
//
//   a record             the dial uses its target and port. `srv` names the SRV record, its
//                        priority and its weight, so a log line can say why this address.
//   no record            the dial uses the host and port the operator wrote. A client's
//                        lookup says the same, and every cluster name in this repo's lanes
//                        is reached this way.
//   the lookup failed    the dial is refused. A resolver that failed has not said "no
//                        record", and dialling the literal host would hide the failure
//                        behind the web host the operator wrote (#1016). The refusal names
//                        the SRV record, so the repair is a DNS edit and not a guess.
//
// `ENODATA`, `ENOTFOUND` and `ENONAME` are the "no record" answers: a name with no SRV
// record, a name that does not exist, and a name that is not valid. Every other code is a
// resolver that failed, `ESERVFAIL` and `ETIMEOUT` among them.
//
// The port the operator wrote does not gate the lookup. The pinned `minecraft-protocol`
// gates its own lookup on 25565 (its `tcpDns` plugin), so a row on another port never
// had its record read, and on any resolver error it dialled the literal host in silence.
// A client's lookup is about the name, so this one is too, and a record's port replaces the
// one the row names. The panel answers both addresses, so a row whose port is replaced is
// one an operator can see.
//
// Two readers ask this module: the backend leg at the socket, and the panel's allowed-server
// answer. The ladder's own bot still reaches its backend through the library's plugin
// (src/ladder/bot.js), so a rung keeps the port gate and the silent fall back until it asks
// here too.
//
// An address that is already an IP, or `localhost`, has nothing to look up, and
// `needsLookup` is how a resolver skips it without a query. The offline rungs dial a
// loopback address, so they reach no network through this module at all.
import dns from 'node:dns/promises'
import net from 'node:net'

export const SRV_PREFIX = '_minecraft._tcp.'
// The words a refusal can carry, one home each, so a caller that logs or reports one cannot
// invent a spelling. The resolver mints them, and nothing else does.
export const SRV_REFUSAL = Object.freeze({
  LOOKUP_FAILED: 'srv_lookup_failed',
  LOOKUP_TIMEOUT: 'srv_lookup_timeout',
  // RFC 2782's "." target: the name says the service is not here.
  NO_SERVICE: 'srv_no_service',
  // Records answered, and none of them is a dial target.
  UNUSABLE: 'srv_unusable'
})
// #1016: the code a refused dial carries on its error, and the two fields beside it. The
// leg that refuses writes them and the claim that reports them reads them, so both ask this
// module for the spelling instead of stating it twice.
export const SRV_UNRESOLVED = 'srv_unresolved'

// The refusal a resolver hands a caller, with the SRV record it is about. One mint, so a
// refusal a lane's resolver throws and one this module answers both name the record an
// operator edits; a caller never states a record name of its own.
export function srvRefusalFor (host, { reason, detail = null } = {}) {
  return { reason, record: srvNameFor(host), detail }
}

// The refusal a dial error carries, or null for an error that is not one. One reader, so a
// field renamed here is renamed for the claim that logs it.
export function srvRefusalOf (error) {
  if (error?.code !== SRV_UNRESOLVED) return null
  return {
    reason: typeof error.srvReason === 'string' ? error.srvReason : null,
    record: typeof error.srvRecord === 'string' ? error.srvRecord : null
  }
}
// A dial is a client waiting on a loading screen, so the query is bounded. The resolver's
// own retries can outlast a player's patience, and the answer is worth nothing late.
export const SRV_TIMEOUT_MS = 2000

// The DNS codes that mean "this name has no SRV record". They are an answer, not a fault.
export const NO_RECORD_CODES = new Set(['ENODATA', 'ENOTFOUND', 'ENONAME'])

const bareHost = host => String(host ?? '').trim().replace(/^\[|\]$/g, '')

// The record a host's address lives in. A trailing dot is the root label, so it names the
// same record and is dropped. The result is what a refusal quotes, and what an operator
// edits when a dial is refused.
export function srvNameFor (host) {
  const name = bareHost(host)
  return SRV_PREFIX + (name.endsWith('.') ? name.slice(0, -1) : name)
}

// Whether this module looks a host up at all. An IP is the machine itself, and
// `localhost` is this pod: both are dialled as written, so a rung that dials one reaches
// no resolver.
export function needsLookup (host) {
  const name = bareHost(host)
  if (name === '') return false
  if (net.isIP(name) !== 0) return false
  return name.toLowerCase() !== 'localhost'
}

// One record out of the list a resolver answered, by RFC 2782: the lowest priority wins,
// and the weight decides among equals, so a heavier member of a group is chosen more
// often. Nothing here is random on its own: `random` is the injection a test pins.
//
// A record a dial cannot take is skipped, and a list with nothing usable in it is a
// refusal by name rather than a literal dial. A target of "." is RFC 2782's "the service
// is decidedly not available at this name", which is an answer and a refusal of its own.
export function chooseSrvTarget (records, { random = Math.random } = {}) {
  const usable = []
  let unavailable = false
  for (const entry of Array.isArray(records) ? records : []) {
    const named = typeof entry?.name === 'string' ? entry.name.trim() : ''
    if (named === '.') {
      unavailable = true
      continue
    }
    const host = named.endsWith('.') ? named.slice(0, -1) : named
    const { port, priority, weight } = entry ?? {}
    if (host === '' || !Number.isInteger(port) || port < 1 || port > 65535) continue
    if (!Number.isInteger(priority) || priority < 0) continue
    if (!Number.isInteger(weight) || weight < 0) continue
    usable.push({ host, port, priority, weight })
  }
  if (usable.length === 0) {
    return unavailable
      ? { target: null, reason: SRV_REFUSAL.NO_SERVICE, detail: 'the SRV record names no service at this name' }
      : { target: null, reason: SRV_REFUSAL.UNUSABLE, detail: 'no record a dial can take' }
  }
  const lowest = Math.min(...usable.map(record => record.priority))
  const first = usable.filter(record => record.priority === lowest)
  const total = first.reduce((sum, record) => sum + record.weight, 0)
  let chosen = first[0]
  if (total > 0) {
    let mark = random() * total
    for (const record of first) {
      mark -= record.weight
      if (mark < 0) {
        chosen = record
        break
      }
    }
  }
  return { target: chosen, reason: null, detail: null }
}

// The query with a bound. A resolver that never answers is refused with the one code this
// module reads as its own, so the reason names the bound rather than a lookup that failed.
function withTimeout (work, timeoutMs) {
  const pending = Promise.resolve().then(work)
  if (!(timeoutMs > 0)) return pending
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      const error = new Error('the SRV lookup did not answer within ' + timeoutMs + ' ms')
      error.code = 'ETIMEOUT'
      reject(error)
    }, timeoutMs)
    timer.unref?.()
    const settle = (answer, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error === null) resolve(answer)
      else reject(error)
    }
    pending.then(answer => settle(answer, null), error => settle(null, error))
  })
}

// The resolver a dial asks. `querySrv` is injected, so a test answers from a fixture and
// no test reaches the network; the default is the one `node:dns` call.
export function createSrvResolver ({ querySrv = dns.resolveSrv, timeoutMs = SRV_TIMEOUT_MS, random = Math.random } = {}) {
  // The answer for a host this module does not look up: the address as it was written.
  const literal = (host, port) => ({ host, port, srv: null, refusal: null })


  return async function dialAddress ({ host, port } = {}) {
    const written = { host: String(host ?? ''), port: Number(port) }
    if (!needsLookup(written.host)) return literal(written.host, written.port)
    const record = srvNameFor(written.host)
    let answer
    try {
      answer = await withTimeout(() => querySrv(record), timeoutMs)
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : null
      if (NO_RECORD_CODES.has(code)) return literal(written.host, written.port)
      return {
        ...literal(written.host, written.port),
        refusal: srvRefusalFor(written.host, {
          reason: code === 'ETIMEOUT' ? SRV_REFUSAL.LOOKUP_TIMEOUT : SRV_REFUSAL.LOOKUP_FAILED,
          detail: code ?? String(error?.message ?? error).slice(0, 200)
        })
      }
    }
    const chosen = chooseSrvTarget(answer, { random })
    if (chosen.target === null) {
      return { ...literal(written.host, written.port), refusal: { reason: chosen.reason, record, detail: chosen.detail } }
    }
    return {
      host: chosen.target.host,
      port: chosen.target.port,
      srv: {
        record,
        target: chosen.target.host,
        port: chosen.target.port,
        priority: chosen.target.priority,
        weight: chosen.target.weight
      },
      refusal: null
    }
  }
}

// The resolver this repo's lanes and its panel use. A leg takes another one as an option,
// which is how a test answers from a fixture.
export const resolveDialAddress = createSrvResolver()
