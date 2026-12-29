// B1 monoplayer core: product-shaped composition root.
//
// The protocol spike (src/spike/proxy.js) is frozen; this module is where the product
// lives. Everything real-scoped is injected: the front-leg and backend-leg adapters
// (fakes in src/legs/fake-legs.js) and the clock. With no --start flag the CLI never
// opens a socket and no Microsoft auth is touched — B1 is the pure core plus fake
// integration only.
//
// Adapter interfaces (real legs, built in G1/M4, implement these). Neither list is
// here. The call-ins each leg carries, the method of the core each one reaches, and
// its payload shape are declared in src/service/wire-leg-to-core.js: one table per
// interface, one row per call-in.
//
// The rest of each interface is what a row cannot name: the readings the core takes
// off a leg, and `close()`, which no code here calls and the teardowns await. Those
// are the two blocks under the section "Interface for the live legs" in
// docs/product-core.md.
// test/tooling/product-core-map.test.js holds the blocks to the calls this module
// makes, to the legs that answer them, and asks each one for `close()`, which no code
// in this file calls. A list in this comment would be a second home, and the shorter
// one (#763).
//
// The leg owns the signing, because the signature needs the puppet's profile
// keys and the puppet connection's own last-seen window, and neither belongs to
// the core. The two calls the core makes on it that way are rows of
// BACKEND_LEG_CALL_INS: `chat` and `answerHeldGate` (#19, #73). A leg without
// the first drops the human's chat and counts it, and a leg without the second
// leaves a configuration gate held when its last client detaches.
//
// A hand-built harness may omit the front table's two optional reconfiguration rows;
// the core then degrades to a state replay at the target's login and logs
// reconfigurationRestoreNoFinish.
//
// The one call the core makes on this leg that way is a row of
// FRONT_LEG_CALL_INS: `preAuthStats` (#627), the pre-auth window's own numbers. The
// window is created in the leg, so the lane snapshot reads it there instead of
// keeping a copy of a count that moves with every socket. A leg without the row
// answers the snapshot's `preAuth` as null, which is a fact about the lane: no
// window is not a window of zeroes.
//
// A front leg delivers through channels, not through one attachment: its driver
// and its spectators each hold one, with their own delivery record and client
// information (src/core/channels.js). A write with no `channel` reaches every
// channel on the body; a write with one reaches that connection alone, which is how
// a spectator is handed its body's replay.
//
// #592, #605: the core applies both tables in start() and keeps what each leg did not
// carry in `legWiring`, one report per interface. A lane reads the holes on the start record,
// because the core publishes no report (#817), and a lane adds no row to the tables: it
// builds a leg and starts a core.
//
// #824: a call-in holds one handler, and a lane's hand registration on a leg it hands the
// core is refused at this start() rather than replaced in silence. #918: the member holding
// that setter cannot be written over either, so the refusal is the property's and not only the
// call's. Both rules are src/legs/call-in-handler.js's.

import { bumpBounded } from '../core/bounded-counter.js'
import { WARM_MARKER } from '../core/state-cache.js'
import { createBodyCaches } from '../core/body-caches.js'
import { addressName, pickSlug } from '../core/picker.js'
import { bodyAvailability } from '../core/body-availability.js'
import { accountIdentifier, stampIdentity } from '../core/channels.js'
// #1016: the refusal a dial hands this path, read through the module that states it, so the
// code and its fields have one spelling (src/legs/srv.js).
import { srvRefusalOf } from '../legs/srv.js'
import { forceWarm, shouldForceWarm } from './readiness.js'
import { BACKEND_LEG_CALL_INS, FRONT_LEG_CALL_INS, wireLegToCore } from './wire-leg-to-core.js'
import {
  FABRIC_BRAND,
  brandFrame,
  capFromLogin,
  chunkBoundFor,
  mergeClientSettings,
  normalizeClientSettings
} from '../core/client-settings.js'
import { createFrontIdentity } from '../core/identity.js'
import { sameUuid } from '../custody/util.js'
import { custodyRefusalOf } from '../custody/cache.js'
import { synthAttach } from '../core/join-synth.js'
import { replaySummary } from '../core/replay-summary.js'
import { noticeFrames, noticeId, systemChatFrame } from '../core/notice.js'
import { SKIN_FRAME, carriesTextures, playerInfoEntry, skinEntryOf, skinPlayerInfoPacket } from '../core/skin.js'
import { CHANNEL_ROLES, WRITE_OUTCOMES, writeOutcome } from '../core/channels.js'
import { createVirtualPlayers, playerEntityTypeFor } from '../core/virtual-players.js'
import { spectatorModeFrames } from '../core/spectator-mode.js'
import { classifyServerbound, capturePose, chatText } from '../core/relay.js'
import { CHAT_FRAMES, CHAT_MODES, chatRelayAllowed, clientboundPolicy, DECISION } from '../core/clientbound-policy.js'
import { createPendingDialog } from '../core/pending-dialog.js'
import { createPendingPlayerInfo } from '../core/pending-player-info.js'
import { DEFAULT_MAX_PACKS, createPendingResourcePacks } from '../core/pending-resource-pack.js'
import { createSession, STATES } from '../core/session.js'
import { createTransfer, TRANSFER_KINDS } from '../core/transfer.js'
import { redact } from '../observability/redact.js'
import { DEFAULT_DEADLINE_MS, DEFAULT_MAX_CONNECTIONS, MAX_DEADLINE_MS } from '../core/preauth-window.js'
import { flag } from './cli.js'
import { isIPv6 } from 'node:net'
import { pathToFileURL } from 'node:url'

// --- config ---

// The two `.secrets` paths below restate `DEFAULT_ACCOUNTS_DIR`
// (custody/accounts.js) and `DEFAULT_WHITELIST_FILE` (custody/store.js) on
// purpose. Both custody modules import `node:fs`, and this module is loaded by
// every test that builds a core config and by `--print-config`, so importing
// them here would drag file I/O into the pure path (#104).
export const DEFAULT_CONFIG = Object.freeze({
  version: '26.1',
  // 'read-only' (the default): relay clientbound chat to the attached client,
  // drop the client's own text.
  // 'commands' (#97): speak the client's commands as the puppet, so /profil,
  // /msg, and /tp reach the server while the account stays silent in open chat.
  // Clientbound chat relays exactly as 'read-only' does.
  // 'full' (#19): also speak the client's open chat on the backend leg as the
  // puppet, with the puppet's own profile keys and window, and relay the
  // server's signed player chat back. Not the default: the signed path needs a
  // live run on the deployed backend to prove it, because a leg without profile
  // keys sends an unsigned frame that a secure-profile server rejects by
  // closing the connection. `chatCapability` in the log answers that question.
  // 'off': drop clientbound chat as well.
  chat: 'read-only',
  front: Object.freeze({ host: '127.0.0.1', port: 25565 }),
  backend: Object.freeze({ host: '127.0.0.1', port: 25565 }),
  puppet: Object.freeze({
    // Assertions, not selectors: when set, the resolved account must match.
    username: null,
    uuid: null,
    // Account selector: UUID, alias, or profile name.
    account: null,
    // G1 token custody (field names only; tokens never appear in config):
    accountsDir: '.secrets/accounts',
    // Raw directory override (deprecated) and its legacy selector.
    cacheDir: null,
    cacheAccount: null
  }),
  // Configuration-phase gate answer: first, last, or a label substring (#21).
  // It never answers a play dialog, which belongs to the human (#20). Null
  // leaves the gate unanswered and a headless leg waits.
  dialogAction: null,
  // #201: the total connection cap on the pre-auth window, which runs from an
  // accepted socket to the attach whitelist's accept. It is the one limit that
  // still counts when a TCP tunnel presents its own address rather than the
  // client's, so it is on by default and a lane cannot be exposed without it.
  // A cap smaller than one cannot bound the window, and loadConfig refuses it
  // instead of starting misconfigured.
  //
  // #205: the deadline on the same window. The cap bounds how many connections
  // sit in it and nothing bounded how long one stayed, so a stranger could hold
  // the window closed with silent sockets. A connection still in the window when
  // its timer fires is destroyed. A deadline of zero cannot bound anything, and
  // loadConfig refuses it for the same reason it refuses a cap of zero.
  preAuth: Object.freeze({
    maxConnections: DEFAULT_MAX_CONNECTIONS,
    deadlineMs: DEFAULT_DEADLINE_MS
  }),
  attachWhitelist: Object.freeze([]),
  attachWhitelistFile: '.secrets/attach-whitelist.json',
  // #257: the picker. Off, because a lane that turns it on promises the client a
  // list of servers it may enter, and no entry is delivered yet: the front serves
  // the configuration baseline, shows the dialog, records the pick, and records a
  // claim against the body it names (#267). Delivery of that body is #269's. With
  // this off, a join with no backend is refused at login with the reason it always
  // gave, `backend_not_ready`.
  //
  // The front leg's own baseline is the other half: `picker` with no
  // configurationBaseline refuses the join instead of inventing one, so a lane
  // cannot promise a picker it cannot show.
  picker: false,
  // #391: the offline legs. On, the service composes an offline front (no
  // encryption, no hasJoined, identities derived from the name the client
  // claims) and an offline backend leg (auth 'offline', a fixed username), so a
  // test lane serves a real backend with no Minecraft account, no custody chain
  // and no Microsoft auth. Off, the live legs are built exactly as they always
  // were. An environment decision, never a key in the control document: the
  // price of this switch is that deploy/manifests must never name it
  // (docs/adr/the-product-may-be-a-test-double.md).
  offlineLegs: false,
  // #229/#264: the runtime control document an operator edits between deploys.
  // Two keys are left, and each path is its own switch: null leaves the lane
  // exactly as it was, and nothing is opened. The attach whitelist's path is
  // attachWhitelistFile, and naming it is also what turns the document on.
  //
  // This module never reads either file. The core stays free of file I/O (#104),
  // and a bad control value is named and ignored at the point of use rather than
  // stopping the lane at boot. See src/service/control.js.
  control: Object.freeze({ allowedServers: null, allowedServersSeed: null }),
  bounds: Object.freeze({
    maxPrefix: 8192,
    maxConfig: 1024,
    maxChunks: 1024,
    maxBlocks: 2048,
    maxEntities: 2048,
    // #213: the depth of one entity's keyed record: 43 metadata indexes, 8
    // whole-value frames, and one slot per effect id. Past 128 the whole entity
    // is dropped rather than truncated.
    maxEntitySlots: 128,
    // The slots the whole entity domain holds, so its memory is a number and not
    // maxEntities times maxEntitySlots.
    maxEntityFrames: 32768,
    maxInventories: 32,
    maxGeneric: 512,
    // #1123: the packs one session may hold. The three holders outside the cache share one
    // shape and not one home: `pending-dialog.js` is bounded by replacement to a single dialog,
    // `pending-player-info.js` by its `maxPlayers` module constant, and this one by a config
    // key, because #1123 asks for a bound an operator can move. A holder with no bound is the
    // unbounded ring the cache exists to replace, and "one entry per uuid" was not a bound: the
    // uuid is the server's to choose, so a server repeating its pack under a new one bought
    // this lane a frame and a second copy of it. No MONOPLAYER_* variable reaches it, as none
    // reaches any other key in this section.
    maxPacks: DEFAULT_MAX_PACKS
  }),
  reconnect: Object.freeze({ delayMs: 1000, attempts: 1, maxDelayMs: 60_000 }),
  // #96: the exact packet journal. Off unless `dir` names a directory.
  //
  // The journal writes one shard per hour and frame kind (#217).
  //
  // `maxBytes` is one shard's seal threshold; `maxTotalBytes` and `maxAgeMs`
  // bound the directory, and retention prunes on start, after every seal, and at
  // close. A seal alone deletes nothing: two days of play wrote ~393 MB in one
  // session, filled a 1 GiB custody volume, and the front CrashLooped on ENOSPC.
  // The budget numbers are repeated in src/observability/journal.js, which owns
  // the retention and the file names; this module stays free of file I/O (#104).
  journal: Object.freeze({
    dir: null,
    maxBytes: 67_108_864,
    maxTotalBytes: 268_435_456,
    // The horizon the budget buys once the entity stream is dropped: 48 hours,
    // or since the last restart, whichever is shorter.
    maxAgeMs: 48 * 60 * 60 * 1000
  }),
  // #99: the human's own player wears the puppet's skin. One `player_info`
  // entry for the human's UUID carrying the textures property the backend sent
  // for the puppet; an entry the client holds already wins over it.
  //
  // On, because a real 26.2 client accepted the property: with no entry for its
  // own UUID it drew a vanilla default skin, and with one it drew the puppet's.
  // The ticket's open question was whether a client accepts a property Mojang
  // signed for a different profile UUID; it does, and it accepts an unsigned copy
  // as well, because it asks for a secure property only for players other than
  // the one it controls. Measured through the dev lane: testdata/skin-verdict.md.
  skin: Object.freeze({ showPuppetSkin: true }),
  transfer: Object.freeze({
    // Follow a backend transfer on the puppet leg. With a client attached the
    // front serves a same-connection reconfiguration, so the client keeps its
    // socket and lands on the target's play state (#22). With nobody attached
    // the puppet moves alone.
    follow: true,
    // A chain deeper than this, or a repeated target, is refused.
    chainLimit: 8,
    // After this long on one server, the chain history resets, so a later
    // transfer to a previously visited server is allowed again.
    chainResetMs: 120_000,
    // Keep the attached client's connection through a followed transfer (or a
    // server reconfiguration): the client re-enters configuration on its own
    // socket and lands in the target's play state (#22). The transfer testbed
    // measured this with a real client on 2026-11-09: one socket, no kick,
    // `transfersSeamless 1`, `frontKicks 0`, the target's login on the same
    // connection. Setting it false is the pre-#22 behaviour: the client is
    // detached, the puppet moves, and the client rejoins.
    keepConnection: true,
    // A kept client's configuration round has a deadline: a target that
    // restarts the phase and then sends nothing must not freeze the human's
    // connection on a loading screen. On expiry the move is restored. 0
    // disables it. Only read while `keepConnection` is on.
    reconfigureTimeoutMs: 30_000
  })
})

// #891: what stops a host, or a port, from being part of an address this service can
// bind or dial, as the half of a sentence an operator reads; null when nothing does. The
// caller appends the value, because it is the one that knows whether it holds a config
// key or a variable somebody typed.
//
// The shape is #815's, read from the other end. A record spells an address `host:port`
// with an IPv6 host in brackets (src/service/start-live.js, `addressName`), so a reader
// can split the host from the port. Config is the pair before that spelling, and it takes
// the host the socket layer takes: a name or an IP address, bare. A colon in a host is
// either an IPv6 address or a port that belongs in the key beside it, and `isIPv6` is
// the parser the sockets layer itself uses to tell those two apart.
//
// What is not asked is whether the host resolves. That is a DNS query in a config loader,
// and a lane whose backend is coming back up must start and retry rather than refuse to
// boot.
export function hostRefusal (host) {
  // A bracket is the record's, not the host's: `[2001:db8::1]:25565` is one string a
  // record prints, and the two halves of it are two config keys here.
  if (typeof host !== 'string' || host.trim() === '' || host.includes('/')) {
    return 'must be a host: a DNS name or an IP address, with no scheme and no path'
  }
  if (host !== host.trim()) return 'must be a host with no surrounding space'
  // A space inside a host is a paste of two values or a quoted YAML scalar, and neither
  // resolves. Naming the space is the whole of the fix.
  if (/\s/.test(host)) return 'must be a host with no space'
  if (host.includes('[') || host.includes(']')) {
    return 'must be a host with no brackets: a bracket belongs to the `host:port` a record prints'
  }
  if (host.includes(':') && !isIPv6(host)) {
    return 'must be a host with no port: that colon is not an IPv6 address, and a port has its own key'
  }
  return null
}

// #891: the port beside that host. `floor` is 0 for a bind that asks the OS for a free
// port, which is how the offline rung and the parity lane come up, and 1 for a dial: a
// connection to port 0 reaches nothing, whatever a listener makes of it.
export function portRefusal (port, floor = 1) {
  if (Number.isInteger(port) && port >= floor && port <= 65535) return null
  return 'must be an integer from ' + floor + ' to 65535'
}

// The sentence a refusal becomes: the label the operator wrote — a config key, or the
// variable that set it — the rule it broke, and the value as they wrote it. A string keeps
// its quotes, so a port that is not a number reads as the text that produced it rather
// than as the NaN it became. One function, because the same typo can arrive as a document
// key and as a variable, and the two messages are what an operator compares.
export function addressSentence (label, reason, value) {
  return label + ' ' + reason + ', got ' + spellValue(value)
}

// The value as the operator wrote it: a string keeps its quotes, and an object or an array is
// spelled the way the document spells it, so a bound handed `[]` does not read as the sentence
// `got ` with nothing after it. A caller that builds a cycle by hand gets the object's own
// spelling rather than a throw from the error path; a document parsed from JSON cannot hold one.
function spellValue (value) {
  if (typeof value === 'string' || (typeof value === 'object' && value !== null)) {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

// The count rule, in one place: a bound, a limit, or a cap that is not a positive integer
// bounds nothing, so the lane refuses to start rather than defaulting the value away — the rule
// config.preAuth.maxConnections states. `reason` is the caller's, because a byte budget names its
// unit and a count of entries does not.
export function refuseCount (label, value, reason = 'must be a positive integer') {
  if (Number.isInteger(value) && value >= 1) return
  throw new TypeError(addressSentence(label, reason, value))
}

export function loadConfig (doc = {}) {
  const merged = {
    ...DEFAULT_CONFIG,
    ...doc,
    bounds: { ...DEFAULT_CONFIG.bounds, ...(doc.bounds ?? {}) },
    reconnect: { ...DEFAULT_CONFIG.reconnect, ...(doc.reconnect ?? {}) },
    transfer: { ...DEFAULT_CONFIG.transfer, ...(doc.transfer ?? {}) },
    front: { ...DEFAULT_CONFIG.front, ...(doc.front ?? {}) },
    backend: { ...DEFAULT_CONFIG.backend, ...(doc.backend ?? {}) },
    puppet: { ...DEFAULT_CONFIG.puppet, ...(doc.puppet ?? {}) },
    control: { ...DEFAULT_CONFIG.control, ...(doc.control ?? {}) },
    preAuth: { ...DEFAULT_CONFIG.preAuth, ...(doc.preAuth ?? {}) },
    skin: { ...DEFAULT_CONFIG.skin, ...(doc.skin ?? {}) },
    journal: { ...DEFAULT_CONFIG.journal, ...(doc.journal ?? {}) }
  }
  if (!Array.isArray(merged.attachWhitelist)) {
    throw new TypeError('config.attachWhitelist must be an array of UUIDs')
  }
  // #891: the two addresses this service binds and dials. Every key beside them was
  // checked and these four were not, so a mistyped port or a host carrying its own port
  // reached the bind and the dial: the lane started, could not connect, and said nothing
  // until a client tried. The front's port may be 0, a bind asking the OS for one.
  for (const [section, floor] of [['front', 0], ['backend', 1]]) {
    const hostReason = hostRefusal(merged[section].host)
    if (hostReason !== null) {
      throw new TypeError(addressSentence('config.' + section + '.host', hostReason, merged[section].host))
    }
    const portReason = portRefusal(merged[section].port, floor)
    if (portReason !== null) {
      throw new TypeError(addressSentence('config.' + section + '.port', portReason, merged[section].port))
    }
  }
  // #262: the allowed-server list's two paths, resolved once, so a value that
  // cannot name a file is refused at boot. Neither file's contents are read here:
  // they are runtime state, read at the point of use.
  for (const key of ['allowedServers', 'allowedServersSeed']) {
    const value = merged.control[key]
    if (value !== null && (typeof value !== 'string' || value.trim() === '')) {
      throw new TypeError('config.control.' + key + ' must be a file path or null')
    }
  }
  if (!CHAT_MODES.has(merged.chat)) {
    throw new TypeError("config.chat must be 'full', 'commands', 'read-only', or 'off'")
  }
  if (typeof merged.picker !== 'boolean') {
    throw new TypeError('config.picker must be a boolean')
  }
  if (typeof merged.offlineLegs !== 'boolean') {
    throw new TypeError('config.offlineLegs must be a boolean')
  }
  if (typeof merged.transfer.follow !== 'boolean') {
    throw new TypeError('config.transfer.follow must be a boolean')
  }
  refuseCount('config.transfer.chainLimit', merged.transfer.chainLimit)
  if (!Number.isFinite(merged.transfer.chainResetMs) || merged.transfer.chainResetMs < 0) {
    throw new TypeError('config.transfer.chainResetMs must be a non-negative number')
  }
  if (typeof merged.transfer.keepConnection !== 'boolean') {
    throw new TypeError('config.transfer.keepConnection must be a boolean')
  }
  if (!Number.isFinite(merged.transfer.reconfigureTimeoutMs) || merged.transfer.reconfigureTimeoutMs < 0) {
    throw new TypeError('config.transfer.reconfigureTimeoutMs must be a non-negative number')
  }
  refuseCount('config.preAuth.maxConnections', merged.preAuth.maxConnections)
  // A deadline above MAX_DEADLINE_MS makes Node fire the timer at 1 ms, which
  // destroys every admitted connection at once. A document that sets one refuses
  // to start rather than taking the front down that way.
  if (!Number.isInteger(merged.preAuth.deadlineMs) || merged.preAuth.deadlineMs < 1 ||
      merged.preAuth.deadlineMs > MAX_DEADLINE_MS) {
    throw new TypeError('config.preAuth.deadlineMs must be an integer between 1 and ' + MAX_DEADLINE_MS)
  }
  // #1167: every key in `bounds` is a count of entries one holder may keep, so a value that is
  // not a positive integer is refused at boot rather than defaulted away — the rule
  // config.preAuth.maxConnections states. `createStateCache` copies this section into its own
  // options and trims each domain by comparing its size against one of them, so a value that is
  // not a number leaves every one of those comparisons false: the domain grows without limit and
  // the lane never says so. A numeric string is the same loss with a quieter face — it coerces
  // and bounds at a number the operator never wrote.
  //
  // One loop over the section this function merged, not a guard per key: the keys share one rule,
  // and a key that joins the section is checked without a second edit. `DEFAULT_CONFIG.bounds`
  // names them, and every key there is a count, so nothing is declared beside the loop. #1123's
  // maxPacks check is this loop's first row, not a neighbour of it.
  for (const [key, value] of Object.entries(merged.bounds)) {
    refuseCount('config.bounds.' + key, value)
  }
  if (typeof merged.skin.showPuppetSkin !== 'boolean') {
    throw new TypeError('config.skin.showPuppetSkin must be a boolean')
  }
  // #96: the journal's caps are the whole point of the ticket, so a value that
  // cannot bound anything is refused here rather than defaulted away.
  if (merged.journal.dir !== null &&
      (typeof merged.journal.dir !== 'string' || merged.journal.dir.trim() === '')) {
    throw new TypeError('config.journal.dir must be a directory path or null')
  }
  for (const key of ['maxBytes', 'maxTotalBytes']) {
    refuseCount('config.journal.' + key, merged.journal[key], 'must be a positive integer of bytes')
  }
  if (!Number.isInteger(merged.journal.maxAgeMs) || merged.journal.maxAgeMs < 0) {
    throw new TypeError('config.journal.maxAgeMs must be a non-negative integer of milliseconds')
  }
  if (merged.journal.maxTotalBytes < merged.journal.maxBytes) {
    throw new TypeError('config.journal.maxTotalBytes must be at least config.journal.maxBytes, ' +
      'so one shard cannot outgrow the directory budget')
  }
  return merged
}

// --- core ---

// Telemetry and journal defaults: inert objects, so a core built without them
// behaves exactly as before (no timers, no sockets, no files).
const NOOP_TELEMETRY = Object.freeze({
  enabled: false,
  log () {},
  metric () {},
  flush: () => Promise.resolve(),
  close: () => Promise.resolve(),
  stats: () => ({ enabled: false })
})
const NOOP_JOURNAL = Object.freeze({
  enabled: false,
  frame () {},
  event () {},
  close () {},
  stats: () => ({ enabled: false })
})

// #1137: what `monoplayer.frames` calls what happened to a clientbound frame. One row
// per decision, so a decision this table does not classify is a row somebody has to
// add, not another arm of a chain.
//
// `per_leg` is `handled`: the leg that owns the frame answers it, drops it, or rewrites it,
// and the router relays none of them as the backend sent it. The four meet different fates,
// so the word names the one thing they share, and a word naming any one of those fates would
// be false of the other three (#1149). `docs/telemetry.md`'s `monoplayer.frames` row carries
// the fates, and the lane that answers two of them before this router sees them, so neither is
// restated here.
//
// `forwarded` is every other fate.
//
// `cache_only` is `cached`: the router keeps the frame for a replay and returns, so it
// never relays it live, and the copy a client is handed is the replay's, which
// `monoplayer.replay.frames` counts.
//
// The word is true of the push as well as the decision: `cache.push` refuses only a frame
// its own classification drops, and it drops exactly what `clientboundPolicy` says not to
// cache, so a `cache_only` frame is always stored.
export const S2C_FRAME_RESULT = Object.freeze({
  [DECISION.STATE]: 'forwarded',
  [DECISION.LIVE_ONLY]: 'forwarded',
  [DECISION.PER_LEG]: 'handled',
  [DECISION.CONTROL]: 'control',
  [DECISION.CACHE_ONLY]: 'cached',
  [DECISION.BLOCK]: 'blocked'
})

// #312: the words a second client reads on a lane that offers no picker. One
// sentence, because the client has no action left: there is no dialog to answer
// and no claim to make. It rides the login-state disconnect, so it is the whole
// of what the player is told.
// How long a claim waits for the batch marker before it takes the same fallback
// startup and reconnect take. Paper 26.x never sends `chunk_batch_finished` to a
// protocol leg (the note on the cache's `forceWarm`), and the dev lane's body
// joined and cached its frames without one. A backend that does batch sends the
// marker inside a second. So the grace costs only a lane that was never going to
// send one. The startup budget is 20 s because it also bounds a boot. A claim is
// an attaching player on a loading screen.
export const CLAIM_WARM_GRACE_MS = 5_000

// The whole wait a claim allows, before it hands the picker back. Exported with
// the grace because a test that drives the injected clock ticks past both.
export const CLAIM_WARM_TIMEOUT_MS = 30_000

// #1063: the word a body ends under when a claim takes the lane from it. It is the session's
// end reason and the record's, and it is not a reason a landing is refused with: the claim
// that ends the body is the claim that dials, so it never reaches a refusal sentence. So it
// needs no sentence family, and test/tooling/claim-landing-title.test.js, which fails on a
// refusal reason that has none, has nothing to read here.
const CLAIM_TAKEOVER = 'claim_takeover'

export const ALREADY_DRIVEN_TEXT =
  'Monoplayer: another player is already driving this server. Try again when they leave.'

export function createMonoplayer ({
  config = loadConfig(),
  backendLeg,
  frontLeg,
  clock,
  logStream = null,
  telemetry = NOOP_TELEMETRY,
  journal = NOOP_JOURNAL,
  // #416: the account every record this core writes names, as one identifier. The
  // service passes the one it resolved. A core built from a config document alone
  // derives it from the puppet it holds. Null names none, and then no record here
  // carries an account key.
  account = null,
  // #229: a function returning the attach whitelist now, called at each login.
  // The live orchestrator passes one when the whitelist file is named, so a UUID
  // added to the file takes effect on the next login with no restart. Null is the
  // default, and config.attachWhitelist is then the whole whitelist, frozen here.
  whitelistSource = null
} = {}) {
  if (!backendLeg) throw new TypeError('backendLeg adapter is required')
  if (!frontLeg) throw new TypeError('frontLeg adapter is required')

  const cfg = config

  // #260: one state cache per body, owned here as a registry. A body's cache is
  // its world's state. It is shared by whoever is later delivered that body, and
  // by nobody else. The lane's own body — the configured backend, with no claim
  // behind it — is named the way a claim names a body. So a claim on that same
  // server lands on the cache the lane already warmed, not on a second one. A
  // body's session is still one per process: a leg per body is #1048, and
  // per-channel delivery is a channel's (#269).
  const bodies = createBodyCaches({ bounds: cfg.bounds })
  const configuredBody = pickSlug(cfg.backend.host + ':' + cfg.backend.port)
  let activeBody = configuredBody
  let cache = bodies.cacheFor(activeBody)
  const identity = createFrontIdentity({
    attachWhitelist: whitelistSource ?? cfg.attachWhitelist,
    puppetProfile: cfg.puppet
  })
  // #261: is a claim held on the body this session serves? A claim is the reason a
  // body is kept alive, so the session asks this at the moment it would arm a
  // retry. The claim is the front leg's record, read there and nowhere else, so
  // this keeps no copy that can drift from the board.
  //
  // A leg that cannot answer has no claim board, and a body nobody can be asked
  // about is not a body to drop: it is kept, which is the contract every lane had
  // before this rule. The gate on `cfg.picker` is the same rule from the other
  // side: a lane with no picker has no claims at all, so its bodies reconnect
  // exactly as they did before.
  function claimHeldOnServedBody () {
    if (typeof frontLeg?.claimOn !== 'function') return true
    const body = claimBodyId()
    if (body === null) return false
    return frontLeg.claimOn(body) !== null
  }

  // #597: the body this session is on, named the way a claim names it. A claim is
  // recorded against a body's canonical name (#265) and a record names the body the
  // session moved to, so this is the one name a claim board and this core agree on.
  // A lane nothing has claimed answers with its configured body.
  //
  // Two readers share it: the reconnect, which asks whether a claim keeps the body
  // alive, and `laneState`, which puts the name on the row. It is not
  // `servedBody`, which also asks whether the body is warm and watchable.
  function claimBodyId () {
    return claimDial?.body ?? claimedBody ?? activeBody
  }

  const session = createSession({
    clock,
    reconnectDelayMs: cfg.reconnect.delayMs,
    reconnectPolicy: {
      attempts: cfg.reconnect.attempts ?? 1,
      maxDelayMs: cfg.reconnect.maxDelayMs ?? 60_000
    },
    claimHeld: cfg.picker === true ? claimHeldOnServedBody : null,
    // The core announces the due reconnect; the adapter/orchestrator owns the
    // actual backend connect (the core never touches the backend leg here).
    onReconnect: ({ delayMs, attempt }) => {
      const target = pendingTransfer
      pendingTransfer = null
      // The dial starts now: the ended leg's late end event, if any, arrives
      // before this and must not be read as the target faulting (#22).
      legHandover = false
      // #260: a move names another server, so it names another body, and the
      // frames it brings are that body's. Any other reconnect dials the body the
      // session already serves, so its cache stays. A restore has already put the
      // session back on the body it came from (failTransfer).
      if (target !== null) {
        // #1063: the body this move lands on is a body the lane serves, and it keeps the name it
        // had. A move changes the address a body is on, and not the body (#889). A body a claim
        // landed on is already named. One that nothing named is named here, from the body the move
        // leaves. That is the lane's own body. It dialled at boot, and no claim has landed on it
        // since. This branch is the one place a followed move lands, so it is the one place the
        // name is set.
        const leaving = claimBodyId()
        activateBody(bodyKeyFor(target))
        // #1015: a transfer takes the body to another server, and a claim names the body
        // the player clicked. With nobody left in it the claim holds nothing: it is
        // released, so the row stops reading claimed and the player can end the body from
        // the row they hold instead of being refused by a hold nobody is in. Nobody means
        // no driver and no watcher, because #261's rule is that a claim is what keeps a
        // body alive, and releasing a watched body's claim would take the body out from
        // under the watcher on the next fault.
        //
        // A claim whose driver followed the move keeps it: the driver is in the same body,
        // and the claim is what keeps that body alive. The body keeps its own name, which
        // is the row the operator lists, while the address it is on changes.
        //
        // The release is not undone if the target never answers. The claim named a body
        // that left the server it named, and a body nobody claims is what #261 says a
        // failed target leaves behind. The address is the target's, because the leg is
        // still pointed at the body's old address until the adapter dials.
        if (!isAttached() && spectators.size === 0 && claimedBody !== null &&
            typeof frontLeg?.releaseClaimOn === 'function') {
          const released = frontLeg.releaseClaimOn(claimedBody)
          if (released !== null) {
            log('claimReleased', {
              body: claimedBody,
              on: addressName(target.host, target.port),
              claimedBy: released.name
            })
          }
        }
        if (claimedBody === null) claimedBody = leaving
      }
      // #22: after a restore the cache holds the snapshot the client was put
      // back on. The returning backend is a fresh session, and its frames must
      // not append to that snapshot: the client already has it, and a later
      // attach would replay a doubled login and configuration.
      if (move.claimRestore()) {
        cache.reset()
        // #98: the packs held under a failed target die with it. The base server
        // this reconnect dials never sent them, and answering it for their UUIDs
        // would be an invented status.
        pendingPacks.clear()
        log('cacheReset', { reason: 'transfer_restored' })
      }
      emit('reconnect_due', { delayMs, attempt, target })
    }
  })

  const metrics = {
    backendFrames: 0,
    configFrames: 0,
    framesCached: 0,
    framesReplayed: 0,
    // #1244, #1125: the replay frames the front leg queued, withheld or refused.
    // `framesReplayed` counts written outcomes, so a frame in one of these three has no
    // written outcome on that selected channel. All four are the attach's: a spectator's
    // landing counts its own set on its record and moves none here (#737), because one sum
    // over two paths would answer neither question.
    replayFramesQueued: 0,
    replayFramesWithheld: 0,
    replayFramesRefused: 0,
    positionsSynthesized: 0,
    serverboundForwarded: 0,
    serverboundDropped: 0,
    serverboundNotAttached: 0,
    serverboundByName: {},
    serverboundDroppedByName: {},
    chatBlocked: 0,
    chatRelayed: 0,
    chatSent: 0,
    clientboundBlocked: 0,
    clientboundBlockedByName: {},
    clientboundUnclassified: 0,
    transfersBlocked: 0,
    transfersFollowed: 0,
    transfersRefused: 0,
    claimDials: 0,
    claimDialsFailed: 0,
    claimBodies: 0,
    // #261: a body somebody asked to end, and a body a client tried to enter while
    // it was down. The second is the picker's own refusal, counted at the front.
    bodyDisconnects: 0,
    // #269: a spectator's own counters. A view is one body replayed to one
    // channel; an ask is the question the front puts before it opens the channel.
    spectateAsks: 0,
    spectatorViews: 0,
    noticesSent: 0,
    noticeFallbacks: 0,
    // #99: one `player_info` frame per attach that gives the human's own UUID
    // the puppet's skin.
    skinFramesWritten: 0,
    skinFramesRefused: 0,
    // #635: the entities the proxy wrote for the puppet, per frame: a spawn, a move, and
    // the despawn that ends a life. A frame the leg could not deliver is not counted here,
    // so each of these is a frame a client was told; the refusal is `virtualPlayersRefused`.
    virtualPlayersAnnounced: 0,
    virtualPlayersSpawned: 0,
    virtualPlayersMoved: 0,
    virtualPlayersDespawned: 0,
    virtualPlayersRefused: 0,
    // #22: same-connection reconfiguration.
    transfersSeamless: 0,
    reconfigurationsStarted: 0,
    reconfigurationsCompleted: 0,
    reconfigurationsRestored: 0,
    reconfigurationRefusals: 0,
    configFramesReconfigured: 0,
    lateFramesAfterHandover: 0,
    noticeGhosts: 0,
    bundleDelimitersDropped: 0,
    nonPlayFramesIgnored: 0,
    resourcePackAcks: 0,
    resourcePackAckFailures: 0,
    // #98: the pack a client answers, and the one a client has not answered.
    resourcePacksHeld: 0,
    resourcePacksRelayed: 0,
    resourcePacksResent: 0,
    // #1164: one held pack offered to one channel, which is a different event from the resend
    // above: a landing writes every pack the holder keeps, and one of those packs offered to two
    // spectators is two offers and no resend. One counter for both read 3 where the log line of
    // that name held no count of 3.
    resourcePacksOffered: 0,
    resourcePacksAnswered: 0,
    resourcePacksRemoved: 0,
    resourcePacksAnsweredOnDetach: 0,
    resourcePacksWithheld: 0,
  // #1123: packs the holder's bound kept out of it, by evicting one to make room or by
  // refusing the frame when every pack it held was still owed an answer. A drop is not a
  // pack the server never sent, which is the pair an operator reads apart.
  resourcePacksDropped: 0,
    brandAnnounced: 0,
    attachesConfiguring: 0,
    configFramesRelayed: 0,
    controlDialogsShown: 0,
    controlDialogsCleared: 0,
    controlDialogsRelayed: 0,
    controlDialogsHeld: 0,
    controlDialogsResent: 0,
    controlDialogsAnswered: 0,
    controlDialogsPuppetAnswered: 0,
    // #73: a configuration gate answered because its last client detached.
    controlDialogsAnsweredOnDetach: 0,
    clientSettingsSent: 0,
    clientSettingsRewritten: 0,
    clientSettingsFailed: 0,
    attaches: 0,
    denials: 0,
    frontKicks: 0
  }

  // Bounded per-name counters. Packet names are a fixed protocol vocabulary,
  // so the cap only guards against a client sending nonsense names.
  // #438: the rule is src/core/bounded-counter.js, the same one the front leg counts
  // its picker refusal reasons with. The cap below is this service's own fact.
  const MAX_NAMES = 128
  function bumpName (map, name) {
    return bumpBounded(map, name, MAX_NAMES)
  }
  // Interactions are rare and are the ones that fail silently on a real
  // backend, so each one gets its own log line (name only, no payload).
  const ACTION_SERVERBOUND = new Set([
    'use_item', 'block_place', 'block_dig', 'use_entity', 'attack',
    'held_item_slot', 'window_click', 'close_window', 'set_creative_slot',
    'set_slot_state', 'select_bundle_item', 'pick_item_from_block',
    'pick_item_from_entity', 'arm_animation', 'player_loaded', 'player_input'
  ])

  // Connection-control frames that are worth one log line each. Chat stays
  // out: a blocked signed chat frame is counted, not logged per message.
  const LOGGED_BLOCKS = new Set([
    'start_configuration',
    'kick_disconnect',
    'cookie_request',
    'store_cookie',
    'disconnect'
  ])
  const TRANSFER_REFUSED_NOTICE =
    '[Monoplayer] The server asked to move this session elsewhere. ' +
    'The proxy could not follow it, so you stay on the current server.'
  const TRANSFER_FOLLOW_REASON =
    'This session is moving. Reconnect in a few seconds to continue.'
  // #22: the failed-target notice. The target address never appears here:
  // the notice is proxy speech about the human's own session.
  const TRANSFER_RESTORED_NOTICE =
    '[Monoplayer] The new server could not be reached. ' +
    'You are still on the previous server.'
  const RECONFIGURE_REASON =
    'The server reconfigured this session. Reconnect in a few seconds.'

  const logs = [] // redacted JSON lines, bounded
  const listeners = new Map() // type -> Set<fn>
  const unclassifiedLogged = new Set()
  // #887: both legs are wired, which is why start() sets it after the wiring and not
  // before it: a registration a leg refuses leaves this false.
  let started = false
  // #592, #605: what each leg carried when the core wired it, or null before
  // start(). It is the report wireLegToCore gives, one per interface: the start record
  // carries the missing names from it, and `backendCarries` reads a call from it. No
  // getter publishes it, because every reader of one was a test (#817).
  let legWiring = null
  // #269: a driver is delivered a body. Delivery is the front leg's channels now, so
  // this is only what the session knows: one driver, one body, one attach.
  let attached = false // a driver is delivered the body (configuring or attached)
  // #16: the pre-warm early attach. `backendConfiguring` is true from the
  // backend's first configuration frame until its play login. `earlyAttach`
  // holds the client that attached during that window; `pendingEarlyReplay`
  // holds the replay it still needs. `frontPlayReady` says the attached
  // client itself finished its configuration and can take play frames.
  let backendConfiguring = false
  let earlyAttach = null
  let pendingEarlyReplay = null
  let frontPlayReady = false
  // #259/#516: the spectators whose channel has been handed its body and has not
  // gone, keyed by channel id. The front owns the channels, so it is the front that
  // says when one closes. This holds only what the relay needs to know: is anybody
  // watching a body nobody drives, and which of them still needs the entry that names
  // their own player. It holds channel ids rather than a count, because a channel
  // that closes before it was handed the body closes as a spectator's too. A count
  // would take one spectator away for it, and the relay would stop under a spectator
  // that stayed.
  //
  // The value is the player that channel is (its name and UUID), where its client is, and
  // the skin its account's answer carried. All of it is the core's own copy: the leg's
  // channel record (src/core/channels.js) holds what the leg answers from its socket, and
  // the core is told a spectator's identity once, when it lands. #636: the pose joins them,
  // seeded from the body's own pose at the landing, because the proxy is what put that
  // client there, and moved by the frames the front hands over after it (#269 drops the
  // frame and keeps the position). #685: the skin joins them too, and it is the one home of
  // it: the entry on that spectator's own channel and the announcement of that player on
  // every other channel both read this field and neither keeps a copy.
  const spectators = new Map()
  let brandAnnounced = false // #17: one brand per backend connection
  let backendViewDistance = null // #18: the backend's advertised cap, this connection
  // #18: the last human's client information. It survives a detach, like a
  // real client's options survive a reconnect; only a fresh process starts from
  // the defaults.
  let humanClientSettings = null
  let frontTeleportSeq = 0 // proxy-owned teleport IDs
  let transferNoticeSent = false // one refusal notice per attach
  let noticeSeq = 0 // one advancing id per notice, so a removal names its own
  let pendingTransfer = null // target for the next reconnect_due
  // #258: the one body this session has dialled for a picker claim, or null. It is
  // a slot rather than a map because the session holds one backend connection.
  // #260 gave each body its own cache, so what still refuses a second body is the
  // session and not the cache. A leg per body is #1048, and delivery is a
  // channel's (#269).
  let claimedBody = null
  // The body this session dialled for a claim, and the address it dialled. It is
  // what lets a second claim on the same body wait again instead of dialling a
  // second one, and it survives a wait that timed out: the body is still connected.
  let claimDial = null
  // The default path: a backend start_configuration ends the leg, and the end
  // handler turns that into a kick with the reconfiguration reason.
  let reconfigureRequested = false
  // #22/#628: the move coordinator. `move` owns the pre-transfer snapshot, the
  // session transitions and every move-scoped view. `attachedName` is the
  // human the replay is built for.
  let move = createTransfer({ session, cache })
  // #628: the record's attempt id is unique across coordinator replacements, so
  // the service numbers the attempts it starts.
  let moveAttemptId = 0
  // The deadline for a client's configuration round: a server that restarts
  // configuration and sends nothing must not freeze the human forever.
  let reconfigurationTimer = null
  // #87: the move's completion is waiting for the target's first terrain frame,
  // so the wait is logged once and not once per play frame.
  let reconfigurationWaitingWorld = false
  let attachedName = null
  // #99: the human's UUID, which the front verified before it attached. It is
  // the profile the skin frame names, and the attach path is the only place it
  // is known.
  let attachedUuid = null
  // The puppet as the backend's own `player_info` frame states it: the uuid the frame
  // lists, the name beside it, and the skin. Null until a relayed frame carries one, and
  // the proxy never invents a skin. #614: a skin frame names one player, so the player and
  // the property are read from the same entry, and neither can come from a stranger's.
  let puppetSkin = null
  // Set once, when a frame carried a skin the config could not attribute.
  let puppetSkinUnidentifiedLogged = false
  // Whether the client has received the skin frame since the last replay. A
  // client's entry for a UUID wins over a later add_player for it, so a second
  // frame for the same play state would be a write nobody sees.
  let skinSent = false
  // A backend frame arriving proves the leg has a live session again; the
  // serverbound pipeline refuses to write into a leg that is between
  // connections (a transfer or a restore).
  let backendSessionOpen = false
  // The leg the core ended on purpose for a handover. Its late end event is
  // not the moved-to target faulting, and must not restore the client.
  let legHandover = false
  // A play login counts once per backend connection. The state alone cannot
  // answer this: a restored or reconfiguring session is already `attached`.
  let awaitingBackendLogin = true
  // #16: the last control dialog the human has not answered. It survives a
  // detach and is re-sent on attach. A control dialog is neither cached nor
  // replayed, so this is the one copy and a replay cannot deliver a stale one.
  const pendingDialog = createPendingDialog()
  // #1123: the holder's bound is the config document's, so a lane can be given a larger one
  // without a code change, and the compiled default is what a document that names none gets.
  const pendingPacks = createPendingResourcePacks({ maxPacks: cfg.bounds.maxPacks })
  // #1030: the backend's own `player_info` adds. The cache may not keep the frame (#1027), and
  // a client skips a player's body until it holds that player's entry, so the copy that makes
  // a spectator's world hold its players is this one.
  const pendingPlayerInfo = createPendingPlayerInfo()
  // #16: the state of a dialog the puppet answered itself (the configuration
  // gate click, #21) on this connection. The leg answers the frame before the
  // core sees it, so the core consumes this marker instead of holding a
  // question that is already closed.
  let puppetAnsweredDialog = null
  const transferChain = { visited: new Set(), depth: 0, resetTimer: null }

  // #416: the account the lane speaks for, and the body this core is serving. Both
  // are read at the call, so a record written after a claim names the body it moved
  // to, and a record that names a body itself keeps that one. There is no channel
  // here: a channel is the front leg's record (src/core/channels.js).
  const recordAccount = account ?? accountIdentifier({ uuid: cfg.puppet.uuid, name: cfg.puppet.username })

  // The body a record names, or null when the lane holds none. The open session is
  // what says the lane holds one: a picker lane dials nothing until a claim does, so
  // its records before a pick name the account and no body (#263 D2). The body is
  // `activeBody`, which a claim's dial and a followed move both set, so a record
  // after a move names the body the session is on and not the one it left. The
  // records that name a body after its session ended pass their own.
  function recordBody () {
    return backendSessionOpen ? activeBody : null
  }

  function log (event, fields = {}) {
    const record = stampIdentity(fields, { account: recordAccount, body: recordBody() })
    const line = redact(JSON.stringify({ t: clock?.now?.() ?? Date.now(), event, ...record }))
    logs.push(line)
    if (logs.length > 4096) logs.shift()
    if (logStream) logStream.write(line + '\n')
    emit('log', { line })
    // Lifecycle records only: one OTLP log per core log call, never per frame.
    telemetry.log({ event, fields: record })
  }

  function emit (type, payload) {
    const set = listeners.get(type)
    if (set) for (const fn of set) fn(payload)
  }

  function on (type, fn) {
    if (!listeners.has(type)) listeners.set(type, new Set())
    listeners.get(type).add(fn)
  }

  function isAttached () {
    // #22: a client following a move is still the driver; it is not
    // attachable around, and its frames are the human's.
    return attached && (
      session.state === STATES.ATTACHED ||
      session.state === STATES.CONFIGURING ||
      session.state === STATES.TRANSFERRING
    )
  }

  // Live play frames only go to a front client that is in play. A pre-warm
  // early attach is still finishing its configuration; a play frame sent
  // before that would be parsed as a configuration frame by the client.
  function canRelayPlay () {
    return attached && session.state === STATES.ATTACHED && frontPlayReady
  }

  // #259: the body's stream goes out while anybody is in play on it, and a
  // spectator counts as one. A body whose driver left keeps its session and its
  // state, and a client watching it should follow the world rather than a frozen
  // replay. The front drops the write when no channel holds the body, so this is
  // permission to try, not a promise of a reader.
  function canDeliverPlay () {
    return canRelayPlay() || (spectators.size > 0 && servedBody() !== null)
  }

  // --- front-leg login pipeline (pure decisions; adapter owns kick/close IO) ---

  // Whitelist review: Login Start. Denied here, i.e. strictly before
  // Login Success can ever be sent for that connection. The backend readiness
  // gate sits here too: a client that logs in while the puppet has no backend
  // session would be handed an incomplete configuration and crash in registry
  // loading, so deny early with a reason the front turns into a clear kick.
  function processLoginStart (payload = {}) {
    const decision = identity.reviewLoginStart(payload)
    if (!decision.allowed) {
      metrics.denials++
      telemetry.metric('monoplayer.denials', 1, { reason: decision.reason, phase: decision.phase })
      log('attachDenied', { reason: decision.reason, phase: decision.phase, uuid: payload.uuid })
      emit('attach_denied', decision)
      return decision
    }
    // Warm is the attach-ready set. #16: a client may also attach while the
    // backend connection is still in its configuration phase. It follows the
    // puppet's configuration stream and lands in play when the backend logs in.
    // A second client is not refused here on a lane with a picker: it is sent to
    // the picker, and the claim refuses it (#259). A lane with no picker refuses
    // it below (#312).
    const canAttachConfiguring = backendConfiguring && session.state === STATES.BOOT
    // #257/#259: on a lane with a picker, the picker is the door. Every admitted
    // join reads it, whatever the session is doing, because the claim is the only
    // thing that puts a client into a body.
    //
    // #269 left this to the attached case, so a join while a warm body stood with
    // nobody driving it was attached as that body's driver down the pre-picker path
    // with no claim recorded. Two things followed: the body was driven by a player
    // the claim registry had never heard of, and nobody could watch it, because a
    // spectator's row names a body the picker never offered. Serving the picker first
    // fixes both, and it is what the epic says the picker is for (docs/product-core.md).
    if (cfg.picker === true) {
      log('attachPicker', { uuid: payload.uuid, name: payload.name, state: session.state, attached })
      emit('attach_picker', { uuid: payload.uuid, name: payload.name, phase: decision.phase })
      telemetry.metric('monoplayer.pickers', 1, { player: payload.name })
      return { ...decision, allowed: true, phase: 'picker', picker: true }
    }
    // #312: the picker branch above returned, so this lane offers no picker. There is
    // no dialog to send the second client to, and no claim for it to make. #269
    // deleted the attach slot that used to refuse it at beforeLogin, and that slot
    // was what made the refusal early. Left to the attach, the only answer is the
    // session's `already_attached` at playerJoin, and the client reads that after the
    // body's cached configuration frames have been written to it. The login decision
    // is the last place this lane can say no before any of them, so it says no here,
    // in words a player reads.
    if (attached) {
      const denied = {
        allowed: false,
        reason: 'already_driven',
        text: ALREADY_DRIVEN_TEXT,
        phase: decision.phase,
        // The refusal names the lane shape that produced it: no picker, so the
        // claim had nothing to refuse and the login is the door.
        lane: 'no_picker',
        uuid: payload.uuid,
        name: payload.name
      }
      metrics.denials++
      telemetry.metric('monoplayer.denials', 1, { reason: denied.reason, phase: denied.phase, lane: denied.lane })
      log('attachDenied', {
        reason: denied.reason,
        phase: denied.phase,
        lane: denied.lane,
        uuid: payload.uuid,
        text: denied.text
      })
      emit('attach_denied', denied)
      return denied
    }
    // A join with no body at all is a denial the front turns into a clear kick.
    if (!(session.isAttachReady() || canAttachConfiguring)) {
      const denied = {
        allowed: false,
        reason: 'backend_not_ready',
        phase: decision.phase,
        uuid: payload.uuid,
        name: payload.name
      }
      metrics.denials++
      telemetry.metric('monoplayer.denials', 1, { reason: denied.reason, phase: denied.phase })
      log('attachDenied', { reason: denied.reason, phase: denied.phase, uuid: payload.uuid })
      emit('attach_denied', denied)
      return denied
    }
    return canAttachConfiguring ? { ...decision, phase: 'configuring' } : decision
  }

  // #691: there is no call-in for session verification. The front leg's library answers
  // the sessionserver's hasJoined before `beforeLogin` runs, and the leg holds that
  // answer to the attach whitelist there (src/custody/attach.js, `checkVerified`), so
  // the core is handed a name and a uuid the leg has already verified. A second pass in
  // here had no verifier injected by any lane and no caller in this repo, which is why it
  // is gone rather than declared: a row would put a call on the login path that can only
  // allow while no lane injects a verifier. #721 settled the rest of it: the core keeps no
  // session verification of its own, so this module offers one gate, the login review
  // below, and the session step stays the leg's.

  // #98: the pack is the puppet's installation and the human's answer.
  //
  // The backend keeps a per-player pack status, and server logic that ships a
  // custom UI inside the pack reads it. The puppet never renders one, so two
  // cases, and only two:
  //
  //   a client can answer in this state — hold the frame and relay it. The
  //     human's own `resource_pack_receive` (accepted, downloaded, declined,
  //     failed) is forwarded to the backend as the puppet's, so the server hears
  //     the result the human's client actually produced. The puppet says nothing.
  //
  //   nothing can answer — hold the frame for the next client, and accept and
  //     load as the puppet (3 = accepted, 0 = successfully loaded), so a required
  //     pack never keeps a headless lane out.
  //
  // The held copy is what a later client receives. It lives outside the state
  // cache: as ordinary state a play-state pack sat in the 512-entry generic ring
  // and was evicted about 90 s into the live session, which is the reattach that
  // had no pack at all.
  function handleResourcePack ({ state, name, buffer, data = {} }) {
    const uuid = data.uuid ?? data.id ?? null
    if (name === 'remove_resource_pack') {
      // The UUID is optional on the wire: absent means every pack of this
      // connection, so an absent one clears the holder.
      const dropped = pendingPacks.remove({ uuid })
      metrics.resourcePacksRemoved++
      log('resourcePackRemoved', {
        state,
        uuid,
        all: dropped.all === true,
        // #1123: what the withdrawal took and what the holder still carries are two numbers,
        // and this record printed the first under the name of the second. `held` is what
        // an operator reads to answer "is anything still held", so it has to be that.
        removed: dropped.dropped,
        held: pendingPacks.size,
        attached: isAttached()
      })
      if (!canReceiveControl(state)) return { relayed: false, dropped: dropped.dropped }
      const result = writeFrontRawCounted(buffer, { state, name }, {}, () => {
        metrics.resourcePacksRelayed++
      })
      return { relayed: result.written, dropped: dropped.dropped }
    }
    const added = pendingPacks.add({ state, name, buffer, data })
    // #1123: the bound made room for this frame by dropping what it held longest. One record per
    // dropped pack, named by uuid, with the state it was held in and the bound that dropped it.
    for (const gone of added.evicted) {
      metrics.resourcePacksDropped++
      log('resourcePackDropped', {
        state: gone.state,
        uuid: gone.uuid,
        answered: gone.answered,
        reason: 'bound',
        maxPacks: cfg.bounds.maxPacks,
        held: pendingPacks.size
      })
    }
    if (added.kept) {
      metrics.resourcePacksHeld++
      // #1123: `resourcePacksHeld` counts hold events and cannot answer what is held now, so
      // the record carries the size the holder is at after this frame.
      log('resourcePackHeld', {
        state,
        uuid,
        attached: isAttached(),
        replaced: added.replaced,
        held: pendingPacks.size,
        maxPacks: cfg.bounds.maxPacks
      })
    } else {
      // Every pack the holder kept was still owed an answer to the server, so this frame is not
      // held at all. The client that is attached takes it from the write below; what the bound
      // costs is the copy a later client would have been offered.
      metrics.resourcePacksDropped++
      log('resourcePackDropped', {
        state,
        uuid,
        answered: false,
        reason: 'bound_unanswered',
        maxPacks: cfg.bounds.maxPacks,
        held: pendingPacks.size
      })
    }
    // #614: a pack the relay could not hand a spectator. Two cases, one offer:
    //
    //   a configuration-state frame, which a client in play cannot parse and which
    //     `canReceiveControl('configuration')` writes to every channel anyway, where the
    //     leg refuses it for each spectator's socket. And a frame of either state the
    //     relay withheld, because no driver was in the phase that could answer it.
    //
    // Either way the spectator is in play, and `offerPack` writes the pack in the state
    // it is in. A play-state pack the relay did carry was already handed to every
    // channel, so it is not offered twice.
    if (state === 'configuration' || !canReceiveControl(state)) {
      for (const spectatorChannel of spectators.keys()) {
        offerPack({ state, name, buffer, data, uuid }, { channel: spectatorChannel })
      }
    }
    if (canReceiveControl(state)) {
      const result = writeFrontRawCounted(buffer, { state, name }, {}, () => {
        metrics.resourcePacksRelayed++
        log('resourcePackRelayed', { state, uuid })
        emit('resource_pack', { state, uuid, attached: true })
      }, refused => {
        // The front refused the state it was written in. The pack stays held,
        // so the client's own configuration phase or its replay offers it
        // again; counting it as relayed here would say a client saw it.
        log('resourcePackRelayRefused', { state, uuid, reason: refused.reason ?? null })
      })
      return { relayed: result.written, answered: false }
    }
    // A client is attached but cannot take the frame in this state yet: an
    // early-attach client still in its own configuration when a play-state pack
    // arrives. It is offered the pack at its replay, so the puppet says nothing:
    // a second, invented answer beside the human's is the whole defect.
    if (isAttached()) {
      metrics.resourcePacksWithheld++
      log('resourcePackWithheld', { state, uuid, reason: 'client_attached', attachedState: session.state })
      return { relayed: false, answered: false }
    }
    answerResourcePack(data)
    return { relayed: false, answered: true }
  }

  // The puppet's own answer, for a pack no client could take. The three stages
  // a real client sends are accepted, downloaded, successfully loaded; the
  // server acts on the last two, and a leg with no download to point at cannot
  // honestly claim stage 4, so this writes the two the product has always sent.
  function answerResourcePack (data = {}) {
    metrics.resourcePackAcks++
    const uuid = data.uuid ?? data.id
    try {
      backendLeg.write('resource_pack_receive', { uuid, result: 3 })
      backendLeg.write('resource_pack_receive', { uuid, result: 0 })
      pendingPacks.answered({ uuid, result: 0 })
      log('resourcePackAck', { uuid, result: 'accepted+loaded' })
    } catch (error) {
      metrics.resourcePackAckFailures++
      log('resourcePackAckFailed', { error: String(error?.message ?? error) })
    }
  }

  // A client that just arrived in `state` receives the packs of that state,
  // in the order the backend sent them. A pack of the other state waits: the
  // client would parse it in a phase where the name is a different packet id.
  //
  // Both callers state the client's phase, because the core's own attach has not
  // run at the configuration one: a warm attach is in play, not CONFIGURING, and
  // only the front knows the client is in its configuration round.
  function resendPendingPacks (state) {
    const frames = pendingPacks.list(state)
    if (frames.length === 0) return { sent: 0 }
    let sent = 0
    const written = []
    for (const frame of frames) {
      try {
        if (writtenOutcome(writeFrontRaw(frame.buffer, { state: frame.state, name: frame.name }))) {
          sent++
          written.push(frame.uuid ?? 'none')
        }
      } catch (error) {
        log('resourcePackResendFailed', { error: String(error?.message ?? error).slice(0, 200) })
      }
    }
    metrics.resourcePacksResent += sent
    // #1123: the packs written, named, beside the count. A count of three next to a holder an
    // operator believes holds one pack is a question no record could answer, because the count was
    // all this line carried and the holder's contents were nowhere in the log.
    log('resourcePacksResent', { state, count: sent, uuids: written.join(',') })
    return { sent }
  }

  // #614: one held pack, written on one channel in the state that channel is in.
  //
  // A pack is keyed by the state the backend sent it in, and the packet id is
  // state-scoped: a configuration-state frame's bytes read as another frame in play. So
  // a play-state pack is written as the bytes the backend sent, and a configuration-state
  // pack is re-encoded into play from the fields the holder decoded.
  //
  // Both states are legal for this frame in 26.1 and 26.2: `add_resource_pack` is 0x51
  // in play and 0x09 in configuration in both, and both map to the same named type,
  // `packet_common_add_resource_pack`, so the field layout is identical
  // (`node tools/protocol.mjs frame 26.1 play toClient add_resource_pack`). Measured: a
  // play-state frame decoded and re-encoded from its own fields is byte-identical, so the
  // re-encode changes the packet id and nothing else.
  function offerPack ({ state, name, buffer, data, uuid = null }, { channel = null } = {}) {
    // A play-state pack is the bytes the backend sent. A configuration-state one is
    // re-encoded, because the packet id belongs to the state the client is in.
    const reencoded = state !== 'play'
    let written = false
    try {
      written = writtenOutcome(reencoded
        ? writeFrontPacket(name, data, { channel })
        : writeFrontRaw(buffer, { state: 'play', name }, { channel }))
    } catch (error) {
      log('resourcePackOfferFailed', {
        state,
        name,
        channel,
        error: String(error?.message ?? error).slice(0, 200)
      })
      return false
    }
    if (!written) {
      // The leg found no socket for that channel, or the client's phase refused it. The
      // holder keeps the pack, so a channel that comes back is offered it again.
      log('resourcePackOfferFailed', { state, name, channel })
      return false
    }
    // #1164: an offer is its own counter, named after the line below. `resourcePacksResent`
    // counts the writes `resendPendingPacks` makes, which is what its own line counts.
    metrics.resourcePacksOffered++
    // #1123: and the pack each offer writes, so a client offered the same uuid on two landings
    // reads as that, rather than as two packs nobody can name.
    log('resourcePackOffered', { state, name, channel, reencoded, uuid })
    emit('resource_pack_offer', { state, channel })
    return true
  }

  // #614: every pack the body holds, offered to one channel. A pack is keyed by its UUID
  // and a client applies each by its own document, so the two states' send order does not
  // matter across them. Each list keeps its own.
  function offerHeldPacks ({ channel = null } = {}) {
    let offered = 0
    for (const entry of [...pendingPacks.list('play'), ...pendingPacks.list('configuration')]) {
      if (offerPack(entry, { channel })) offered++
    }
    return offered
  }

  // #98, #73's shape: a client that leaves without answering does not leave the
  // server without an answer. The pack it never answered becomes the puppet's,
  // because a required pack the server hears nothing about can end the session.
  // A pack the puppet can no longer write in its state (configuration, already
  // left) stays held for a client that can answer it.
  function answerPendingPacksOnDetach ({ reason = 'client_disconnect' } = {}) {
    const puppetState = backendConfiguring ? 'configuration' : 'play'
    for (const entry of pendingPacks.unanswered()) {
      if (!backendSessionOpen) {
        metrics.resourcePacksWithheld++
        log('resourcePackWithheld', { state: entry.state, uuid: entry.uuid, reason: 'no_backend_session', detach: reason })
        continue
      }
      // The packet id is state-scoped: a pack asked for in a phase the puppet
      // has left cannot be answered in this one.
      if (entry.state !== puppetState) {
        metrics.resourcePacksWithheld++
        log('resourcePackWithheld', {
          state: entry.state,
          uuid: entry.uuid,
          reason: 'puppet_state',
          detach: reason
        })
        continue
      }
      answerResourcePack(entry.data ?? {})
      metrics.resourcePacksAnsweredOnDetach++
      log('resourcePackAnsweredOnDetach', { state: entry.state, uuid: entry.uuid, detach: reason })
    }
  }

  // #17: servers record the client brand in the configuration phase, and a
  // missing brand is one of the tells that the connection is not a normal
  // client. Announce Fabric Loader on the first configuration frame of every
  // backend connection. The human's brand never replaces it: the front client's
  // brand belongs to a different connection and never crosses.
  function announceBrand () {
    if (brandAnnounced) return { announced: false, reason: 'already_announced' }
    brandAnnounced = true
    const frame = brandFrame()
    try {
      backendLeg.write(frame.name, frame.packet)
      metrics.brandAnnounced++
      log('brandAnnounced', { channel: frame.packet.channel, brand: FABRIC_BRAND })
      return { announced: true }
    } catch (error) {
      // A dead leg during teardown must not consume this connection's one
      // announcement: retry on the next configuration frame.
      brandAnnounced = false
      log('brandAnnounceFailed', { error: String(error?.message ?? error).slice(0, 200) })
      return { announced: false, reason: 'write_failed' }
    }
  }

  // #18: write the client's information with the backend's view distance. The
  // human's locale, skin parts, main hand, and chat settings pass through; the
  // view distance is always the cap, so the server never shrinks the chunk send
  // to the human's local render distance.
  function sendClientSettings (reason) {
    if (backendViewDistance === null) return { sent: false, reason: 'no_backend_view_distance' }
    // #22: a client re-entering configuration sends its settings while the move
    // is still dialing. There is no session to write into yet, and the target's
    // own login re-sends the merged packet.
    if (!backendSessionOpen) {
      log('clientSettingsDeferred', { reason })
      return { sent: false, reason: 'no_backend_session' }
    }
    const packet = mergeClientSettings(humanClientSettings, backendViewDistance)
    try {
      backendLeg.write('settings', packet)
      metrics.clientSettingsSent++
      log('clientSettingsSent', {
        reason,
        attached: isAttached(),
        viewDistance: packet.viewDistance,
        locale: packet.locale,
        skinParts: packet.skinParts,
        mainHand: packet.mainHand
      })
      return { sent: true, packet }
    } catch (error) {
      metrics.clientSettingsFailed++
      log('clientSettingsFailed', { reason, error: String(error?.message ?? error).slice(0, 200) })
      return { sent: false, reason: 'write_failed' }
    }
  }

  // The backend's play login carries the view distance it will use. Raise the
  // cache to hold that view, then ask for it: a client that requests less makes
  // the server send less, so the human's local render distance must never be
  // the value the server sees.
  function applyBackendViewDistance (loginPacket) {
    const cap = capFromLogin(loginPacket)
    backendViewDistance = cap
    if (cap === null) {
      log('backendViewDistanceMissing', {})
      return null
    }
    const chunkBound = cache.raiseChunkBound(chunkBoundFor(cap))
    log('backendViewDistance', {
      viewDistance: cap,
      chunkBound,
      chunkBytes: cache.stats().chunkBytes
    })
    sendClientSettings('backend_login')
    return cap
  }

  // The front leg reports the human client's Client Information as it arrives
  // (configuration for a joining client, play for a later change). Record it,
  // and while a human is attached send it to the backend with the cap. Before
  // an attach it is only recorded; attachPlayer sends it once the human plays.
  function noteClientSettings (data = {}) {
    const normalized = normalizeClientSettings(data)
    if (normalized === null) {
      log('clientInformationIgnored', { reason: 'no_usable_fields' })
      return { noted: false, reason: 'no_usable_fields' }
    }
    humanClientSettings = normalized
    log('clientInformation', {
      attached: isAttached(),
      locale: normalized.locale,
      requestedViewDistance: normalized.viewDistance,
      skinParts: normalized.skinParts,
      mainHand: normalized.mainHand
    })
    if (!isAttached()) return { noted: true, sent: false, reason: 'not_attached' }
    return { noted: true, ...sendClientSettings('client_information') }
  }

  // Every clientbound frame that must not cross to the front goes through
  // here: count, log the rare ones. A transfer is handled separately because
  // it has a follow decision (and a refused transfer gets the local notice).
  // The cache and join-synth consult the same policy, so this is the visible
  // half of one decision, not a separate rule.
  function blockClientbound (state, name, policy = {}) {
    metrics.clientboundBlocked++
    bumpName(metrics.clientboundBlockedByName, name)
    if (policy.unknown) {
      metrics.clientboundUnclassified++
      if (!unclassifiedLogged.has(name)) {
        unclassifiedLogged.add(name)
        log('clientboundUnclassified', { state, name })
      }
      return
    }
    if (LOGGED_BLOCKS.has(name)) log('clientboundBlocked', { state, name })
  }

  // #16: the client that can take a control dialog of `state` right now. A play
  // dialog needs a client in play; a configuration gate needs the client that
  // is still following the puppet's configuration. Sent into the wrong phase,
  // the client parses the frame as the wrong packet.
  function canReceiveControl (state) {
    if (state === 'play') return canRelayPlay()
    // A client following a move is in the same configuration phase (#22), so a
    // gate the target asks reaches it there.
    if (state === 'configuration') {
      return attached && (session.state === STATES.CONFIGURING || move.clientReconfiguring)
    }
    return false
  }

  // #16: the backend leg answered a dialog itself with the configured action,
  // before the frame reached the core. The next show in that state is not a
  // question for the human.
  function notePuppetDialogAnswer ({ state = null } = {}) {
    if (state !== 'play' && state !== 'configuration') return { noted: false }
    puppetAnsweredDialog = state
    log('puppetDialogAnswer', { state })
    return { noted: true, state }
  }

  // One path for every control dialog, in play and in configuration: hold the
  // last unanswered one, relay it to the human who can answer it, and let the
  // serverbound forwarder carry the answer back as the puppet's own frame. No
  // timeout and no auto-click here: a dialog with no client waits. Which dialog
  // the human answers is decided by the leg's policy: a play dialog is always
  // the human's (#20), a configuration gate is #21's.
  function handleControlDialog ({ state, name, buffer, data = {} }) {
    // The puppet answered this one itself before the core heard about it, so
    // there is nothing to hold and no human to ask. The marker is spent here
    // either way: it belongs to exactly one show.
    const answeredByPuppet = name !== 'clear_dialog' && puppetAnsweredDialog === state
    puppetAnsweredDialog = null
    if (answeredByPuppet) {
      metrics.controlDialogsPuppetAnswered++
      log('controlDialogPuppetAnswered', { state, name })
      return { relayed: false }
    }
    if (name === 'clear_dialog') {
      // The server withdrew its question. The client showing it must see that
      // too, or the screen stays open on a dead dialog.
      const outcome = pendingDialog.clear()
      metrics.controlDialogsCleared++
      log('controlDialogCleared', { state, hadPending: outcome.dropped })
    } else {
      const outcome = pendingDialog.show({ state, name, buffer, data })
      metrics.controlDialogsShown++
      log('controlDialogShown', { state, name, attached: isAttached(), replaced: outcome.replaced })
    }

    if (!canReceiveControl(state)) {
      // Nothing to relay to. A shown dialog waits for a client that can answer
      // it; a withdrawal has nothing to withdraw on a client that is not there.
      if (name !== 'clear_dialog') metrics.controlDialogsHeld++
      log('controlDialogNotRelayed', { state, name, attached: isAttached() })
      return { relayed: false }
    }
    const result = writeFrontRawCounted(buffer, { state, name }, {}, () => {
      metrics.controlDialogsRelayed++
      log('controlDialogRelayed', { state, name })
      emit('control_dialog', { state, name })
    }, refused => {
      log('controlDialogRelayFailed', {
        state,
        name,
        reason: refused.reason ?? null,
        ...(refused.error === undefined ? {} : { error: refused.error })
      })
    })
    return { relayed: result.written }
  }

  // #16: a client that just arrived in `state` receives the dialog it was not
  // there to answer. Nothing else re-delivers it, because a control dialog is
  // never cached and never replayed.
  function resendPendingDialog (state) {
    const frame = pendingDialog.forAttach(state)
    if (frame === null) {
      if (pendingDialog.held) {
        // A configuration gate and a play attach are not a delivery: the client
        // would parse the frame in its play phase. The dialog keeps waiting.
        log('controlDialogWithheld', { wanted: state, held: pendingDialog.peek()?.state ?? null })
      }
      return { sent: false }
    }
    if (!canReceiveControl(state)) {
      // The client is in the dialog's state but the puppet is not: a gate the
      // backend asked before it moved on is answered by the backend's own
      // session, not by the human (#21 owns that answer).
      log('controlDialogWithheld', {
        wanted: state,
        held: frame.state,
        reason: 'puppet_state',
        backendConfiguring
      })
      return { sent: false }
    }
    try {
      const result = writeFrontRawCounted(frame.buffer, { state: frame.state, name: frame.name }, {}, () => {
        metrics.controlDialogsResent++
        log('controlDialogResent', { state: frame.state, name: frame.name })
      })
      if (!result.written) {
        const refused = result.outcomes.find(outcome => outcome.outcome === WRITE_OUTCOMES.REFUSED)
        if (refused) {
          log('controlDialogResendFailed', {
            reason: refused.reason ?? null,
            ...(refused.error === undefined ? {} : { error: refused.error })
          })
        }
        return { sent: false }
      }
    } catch (error) {
      log('controlDialogResendFailed', { error: String(error?.message ?? error).slice(0, 200) })
      return { sent: false }
    }
    return { sent: true }
  }

  // One accounting for every chat frame the backend never receives, whether it
  // was dropped by policy, carried no text, or the leg could not send it. Kept
  // in one place so the counters and the event cannot diverge.
  function dropChat (name, reason, fields = {}) {
    metrics.serverboundDropped++
    bumpName(metrics.serverboundDroppedByName, name)
    metrics.chatBlocked++
    log('chatBlocked', { name, reason, ...fields })
    emit('chat_blocked', { name, reason })
  }

  // A proxy notice is local proxy speech, not server speech: it never carries
  // the target address, and it is never cached, so no later attach replays it.
  //
  // The notice rides one synthetic advancement toast (#15), added and removed in
  // the same call: the add queues the toast, and the removal leaves the client's
  // advancement map as the server left it. A toast the front leg cannot write
  // falls back to a local system chat line, so a client in play always gets the
  // notice.
  //
  // The path runs in either state. With no client in play the front leg drops
  // the writes, so the call reports that it wrote nothing rather than claiming a
  // delivery nobody saw, and a caller (#22) can queue the notice for the next
  // attach.
  function sendProxyNotice (text, { reason = 'notice' } = {}) {
    // A notice with no text is a caller bug. Say so in the log instead of
    // throwing into a frame handler.
    if (typeof text !== 'string' || text.length === 0) {
      log('proxyNoticeRejected', { reason, error: 'text_required' })
      return { sent: false, kind: null, id: null }
    }
    const id = noticeId(++noticeSeq)
    if (!canRelayPlay()) {
      log('proxyNoticeUndelivered', { reason, id, error: 'no_client_in_play' })
      return { sent: false, kind: null, id }
    }
    const [add, removal] = noticeFrames({ text, id })
    let caughtError = null
    const failNotice = error => {
      metrics.noticeFallbacks++
      log('proxyNoticeFailed', { reason, id, error })
    }
    // The add may have landed before the removal failed. A removal is idempotent,
    // because it deletes an id the client may never have held, so a retry is the
    // only way back to a clean advancement state. Retry only the channels whose
    // add landed, so a failed add never leaves a removal aimed at another channel.
    const retryRemoval = channel => {
      try {
        const retried = writeFrontPacket(removal.name, removal.packet, { synth: true, channel })
        if (writtenOutcome(retried)) return true
        // Both writes failed after the add landed, so the client keeps this one
        // advancement until its state is rebuilt. The id is never reused, so no
        // later notice names it.
        metrics.noticeGhosts++
        log('proxyNoticeGhost', { reason, id, channel, error: 'write_refused' })
        return false
      } catch (cleanupError) {
        metrics.noticeGhosts++
        log('proxyNoticeGhost', { reason, id, channel, error: String(cleanupError?.message ?? cleanupError) })
        return false
      }
    }
    let failureReason = null
    let toastDelivered = false
    const failedChannels = []
    try {
      const added = writeFrontPacket(add.name, add.packet, { synth: true })
      const removed = writeFrontPacket(removal.name, removal.packet, { synth: true })
      const removals = new Map(removed.map(outcome => [outcome?.channel ?? null, outcome]))
      for (const accepted of added) {
        const channel = accepted?.channel ?? null
        if (accepted?.outcome !== WRITE_OUTCOMES.WRITTEN) {
          failureReason ??= accepted?.error ?? accepted?.reason ?? 'write_refused'
          failedChannels.push(channel)
          continue
        }
        const cleanup = removals.get(channel)
        if (cleanup?.outcome === WRITE_OUTCOMES.WRITTEN) {
          toastDelivered = true
          continue
        }
        if (retryRemoval(channel)) {
          toastDelivered = true
          continue
        }
        failureReason ??= cleanup?.error ?? cleanup?.reason ?? 'write_refused'
        failedChannels.push(channel)
      }
      if (added.length === 0) {
        failureReason ??= 'write_refused'
        failedChannels.push(null)
      }
    } catch (error) {
      caughtError = error
      failNotice(String(error?.message ?? error))
      retryRemoval(null)
      failedChannels.push(null)
    }
    if (caughtError === null && failureReason !== null) failNotice(failureReason)
    const failed = caughtError !== null || failureReason !== null
    if (!failed) {
      metrics.noticesSent++
      log('proxyNotice', { reason, kind: 'toast', id })
      return { sent: true, kind: 'toast', id }
    }
    try {
      const fallback = systemChatFrame(text)
      let chatDelivered = false
      for (const channel of failedChannels) {
        const delivered = writeFrontPacket(fallback.name, fallback.packet,
          channel === null ? { synth: true } : { synth: true, channel })
        if (writtenOutcome(delivered)) chatDelivered = true
      }
      if (!toastDelivered && !chatDelivered) {
        log('proxyNoticeLost', { reason, id, error: 'write_refused' })
        return { sent: false, kind: null, id }
      }
      const kind = toastDelivered ? 'toast' : 'chat'
      metrics.noticesSent++
      log('proxyNotice', { reason, kind, id })
      return { sent: true, kind, id }
    } catch (error) {
      if (!toastDelivered) {
        log('proxyNoticeLost', { reason, id, error: String(error?.message ?? error) })
        return { sent: false, kind: null, id }
      }
      metrics.noticesSent++
      log('proxyNotice', { reason, kind: 'toast', id })
      return { sent: true, kind: 'toast', id }
    }
  }

  // The refusal notice is local proxy speech, not server speech. It never
  // carries the target address.
  function sendTransferNotice () {
    transferNoticeSent = true
    return sendProxyNotice(TRANSFER_REFUSED_NOTICE, { reason: 'transfer_refused' })
  }

  // Shared teardown for a session that cannot continue: a backend fault, a
  // server reconfiguration, or a followed transfer. The transfer branch calls
  // this synchronously before ending the leg, because a socket end event can
  // be skipped when the next connect replaces the client first.
  function teardownBackend ({ reason, kickReason = 'backend_disconnected', retainFront = false } = {}) {
    // #1095: whether the client's session continues onto another server, which is a followed
    // transfer and not a session ending. A follow with no driver on the body has only its
    // target (`pendingTransfer`). A follow that keeps the client's connection has the
    // coordinator's kind as well (#628). Read before the branches below, one of which discards
    // the move.
    const followedTransfer = pendingTransfer !== null || move.kind !== null
    // Per-connection client identity (#17/#18): the next connection announces
    // its own brand and learns its own view distance. The human's client
    // information survives, because the human is still the one playing.
    brandAnnounced = false
    backendViewDistance = null
    backendConfiguring = false
    earlyAttach = null
    pendingEarlyReplay = null
    backendSessionOpen = false
    awaitingBackendLogin = true
    // A dialog belongs to the backend session that asked it; the next session
    // asks its own.
    pendingDialog.clear()
    // #1030: and so does a player entry. The next session lists its players at its own join,
    // and an entry from the session that died names a player this server may never have
    // heard of. A replay sends an add only with the body it belongs to, so a stale entry
    // could not invent one — this bound is what keeps the holder to one session's roster.
    pendingPlayerInfo.clear()
    // #1095: a pack is not a dialog here. The next session pushes its own pack, which is why
    // an ordinary teardown drops this one: a copy from the session that died would be offered
    // beside it. A followed transfer pushes nothing. The server a transfer lands on keeps its
    // own idea of what the player has loaded, so the new connection is never told about the
    // pack again and this copy is the only one there is. It crosses the transfer, and the
    // client that lands after it is offered it at its replay (resendPendingPacks). A transfer
    // is the only end that keeps it: a restore onto the server the transfer left drops it in
    // failTransfer, so a pack the dead target pushed is never offered as that server's (#98).
    if (!followedTransfer) pendingPacks.clear()
    puppetAnsweredDialog = null
    // A move that reaches an ordinary teardown has already lost its client:
    // the snapshot is no longer a state anyone holds. A pending restore is the
    // same, including one whose returning backend just died (#628). A retained
    // teardown is the move itself and keeps it.
    if (!retainFront && (move.kind !== null || move.restorePending)) {
      const kind = move.kind ?? (move.restorePending ? 'restore' : null)
      move.discard()
      reconfigurationWaitingWorld = false
      clearReconfigurationTimer()
      log('moveAbandonedByTeardown', { kind, reason })
    }
    if (session.state === STATES.RECONNECTING) {
      const outcome = session.backendDown({ reason })
      log('backendDown', { reason, frontEnded: false, outcome, repeated: true })
      return outcome
    }
    // #260: the cache of the body whose session ended, and no other body's.
    cache.reset()
    // #233: a reset under a move names the move, so a reconfigure is not filed
    // under a transfer nobody sent. A retained teardown with no move is still the
    // followed-transfer path it has always been.
    log('cacheReset', {
      reason: retainFront ? (move.kind ?? 'transfer') : 'backend_down',
      backendLogins: session.backendLogins
    })
    // #22: a client following a move keeps its connection and the session
    // stays attached to it. One reconnect is armed; the front is never kicked
    // and never told to rejoin.
    if (retainFront && (session.state === STATES.TRANSFERRING || session.state === STATES.ATTACHED)) {
      const retained = session.backendDown({ reason, retainFront: true })
      log('backendDown', { reason, frontEnded: false, retained: true, outcome: retained })
      return retained
    }
    if (isAttached()) {
      // Session invariant: the attaching client cannot survive the backend.
      detachedHandoff()
      session.detach({ reason: `backend_down:${reason}` })
      const outcome = session.backendDown({ reason })
      log('backendDown', { reason, frontEnded: true, outcome })
      frontLeg.end(kickReason)
      emit('backend_down', { reason, target: pendingTransfer })
      return outcome
    }
    const outcome = session.backendDown({ reason })
    log('backendDown', { reason, frontEnded: false, outcome })
    emit('backend_down', { reason, target: pendingTransfer })
    return outcome
  }

  function clearTransferChain (reason) {
    const had = transferChain.depth > 0
    if (transferChain.resetTimer) {
      clock?.clearTimeout?.(transferChain.resetTimer)
      transferChain.resetTimer = null
    }
    transferChain.visited.clear()
    transferChain.depth = 0
    if (had) log('transferChainReset', { reason })
  }

  // A server we stay on for a while is no longer part of a redirect chain.
  // Without this, returning to a previously visited server later in the same
  // process would look like a loop.
  function scheduleTransferChainReset () {
    if (transferChain.resetTimer) {
      clock?.clearTimeout?.(transferChain.resetTimer)
      transferChain.resetTimer = null
    }
    if (!clock?.setTimeout || !cfg.transfer.chainResetMs) return
    transferChain.resetTimer = clock.setTimeout(() => {
      transferChain.resetTimer = null
      clearTransferChain('dwell')
    }, cfg.transfer.chainResetMs)
    transferChain.resetTimer?.unref?.()
  }

  function refuseTransfer (reason, host, port, valid) {
    metrics.transfersRefused++
    log('transferRefused', {
      reason,
      host: valid ? host : null,
      port: valid ? port : null,
      depth: transferChain.depth
    })
    // Only a client in play can display a notice: a configuring client would
    // parse a play frame as configuration, and writing one would hand it a
    // frame it cannot read. A refusal in that window is dropped rather than
    // queued, because the queue belongs to the pending-notice work in #22.
    if (canRelayPlay() && !transferNoticeSent) sendTransferNotice()
    else if (isAttached() && !transferNoticeSent) {
      log('transferNoticeSkipped', { reason: 'client_not_in_play' })
    }
  }

  // A backend transfer. The frame never crosses to the front; the decision is
  // whether the puppet follows it. Following means: end this session, dial the
  // target on the next reconnect, reset the cache. With a client attached the
  // client keeps its connection and re-enters configuration when the target's
  // configuration begins (#22); with nobody attached the puppet moves alone.
  function handleTransfer (data = {}) {
    metrics.clientboundBlocked++
    metrics.transfersBlocked++
    bumpName(metrics.clientboundBlockedByName, 'transfer')

    const host = typeof data.host === 'string' ? data.host.trim() : ''
    const port = Number(data.port)
    const valid = host.length > 0 && Number.isInteger(port) && port > 0 && port <= 65535
    if (!cfg.transfer.follow) return refuseTransfer('disabled', host, port, valid)
    if (!valid) return refuseTransfer('invalid_target', host, port, valid)
    // One move at a time: a second transfer during a reconfiguration would
    // tear down the connection the first move is holding.
    if (move.kind !== null) return refuseTransfer('in_flight', host, port, true)
    // A client that is still finishing its own configuration cannot start a
    // second one, and the move would write play frames into it. The puppet
    // stays where it is instead.
    if (cfg.transfer.keepConnection && isAttached() && !frontPlayReady) {
      return refuseTransfer('client_not_in_play', host, port, true)
    }
    const key = `${host}:${port}`
    if (transferChain.visited.has(key)) return refuseTransfer('loop', host, port, true)
    if (transferChain.depth >= cfg.transfer.chainLimit) return refuseTransfer('chain_limit', host, port, true)

    if (transferChain.resetTimer) {
      clock?.clearTimeout?.(transferChain.resetTimer)
      transferChain.resetTimer = null
    }
    transferChain.visited.add(key)
    transferChain.depth++
    pendingTransfer = { host, port }
    metrics.transfersFollowed++
    log('transferFollow', { host, port, depth: transferChain.depth })

    // #22: with `transfer.keepConnection` on, the client keeps its connection
    // and the move holds the pre-transfer state so a target that never answers
    // can be rolled back onto the same socket. With the key off, the client is
    // detached and rejoins the proxy once the puppet is warm on the target.
    const begun = beginKeptMove({ target: { host, port }, kind: TRANSFER_KINDS.TRANSFER, reason: 'backend_transfer' })
    if (begun.began) {
      metrics.transfersSeamless++
      log('transferSeamless', { host, port, depth: transferChain.depth })
      emit('transfer_seamless', { host, port })
    }

    teardownBackend({
      reason: 'backend_transfer',
      retainFront: begun.began,
      kickReason: TRANSFER_FOLLOW_REASON
    })
    // A retained client keeps the session in `transferring`, so the ended
    // leg's own end event cannot be told apart from a fault by state alone.
    legHandover = begun.began
    try {
      backendLeg.end('backend_transfer')
    } catch (error) {
      log('transferFollowEndFailed', { error: String(error?.message ?? error) })
    }
  }

  // #22: start a move that keeps the client's connection, and hold the pre-move
  // state so a target that never answers can be rolled back onto the same socket.
  // One body: the transfer frame and the backend's own `start_configuration`
  // differ in where the intent comes from and not in what it does.
  //
  // Returns `began` false when the key is off or nobody is attached: the caller
  // then takes the ordinary backend-down path, which detaches the client and
  // lets it rejoin the warm target.
  function beginKeptMove ({ target, kind, reason }) {
    if (!cfg.transfer.keepConnection || !isAttached()) return { began: false }
    // #260: a transfer is bound to the active body's cache before it begins. One
    // left bound to a body an earlier move left behind would snapshot the wrong
    // state. #1248: this is the one entry point for a kept move, so a
    // reconfiguration binds the active cache too.
    if (moveCanBeReplaced()) move = createTransfer({ session, cache })
    const attemptId = moveAttemptId + 1
    const begun = move.begin({ target, kind, reason, origin: activeBody, attemptId })
    if (begun.began !== true) return { began: false, reason: begun.reason }
    moveAttemptId = attemptId
    frontPlayReady = false
    reconfigurationWaitingWorld = false
    // #87: the loading screen starts on the intent, not on the target's first
    // configuration frame. The client enters its own configuration phase now,
    // so it stops dropping serverbound frames into a play session that no
    // longer exists, and the human sees the move begin instead of a frozen
    // world for the length of the dial. A leg that cannot serve the round
    // reports it here; the first configuration frame tries again below.
    startClientReconfiguration()
    return { began: true, kind, target }
  }

  // The orchestrator calls this when a followed target cannot be reached; the
  // next reconnect must use the configured base backend.
  function abortTransfer (reason = 'aborted') {
    const abandoned = pendingTransfer
    pendingTransfer = null
    clearTransferChain(reason)
    log('transferAborted', {
      reason,
      host: abandoned?.host ?? null,
      port: abandoned?.port ?? null
    })
    // #22: an abandoned move with a client attached is restored, not left
    // waiting on a server that will never answer.
    const restored = failTransfer({ reason: `transfer_aborted:${reason}` })
    return { abandoned, ...restored }
  }

  // --- #22: same-connection reconfiguration ---

  // The client's loading screen starts on the move intent, before the target
  // answers (#87), on the connection the client already holds. The first
  // configuration frame also calls this, so a leg that refused the intent's
  // round gets another try when there is a configuration to serve.
  function startClientReconfiguration () {
    const kind = move.kind
    if (kind === null || move.clientReconfiguring) return { started: false, reason: 'not_moving' }
    const started = typeof frontLeg.startReconfiguration === 'function'
      ? frontLeg.startReconfiguration({ reason: kind })
      : { started: false, reason: 'leg_unsupported' }
    if (started?.started !== true) {
      // The front cannot re-enter configuration. The move still runs: the
      // client keeps its play state and gets the target's replay at its login,
      // which is a world rebuild rather than a loading screen.
      metrics.reconfigurationRefusals++
      log('reconfigurationRefused', {
        reason: started?.reason ?? 'unknown',
        kind,
        state: session.state
      })
      return { started: false, reason: started?.reason ?? 'unknown' }
    }
    move.startClientRound()
    frontPlayReady = false
    metrics.reconfigurationsStarted++
    armReconfigurationTimer()
    log('reconfigurationStarted', { kind, target: move.target })
    emit('reconfiguration_started', { kind, target: move.target })
    return { started: true, kind }
  }

  // A configuration round has a deadline. A target that restarts configuration
  // and then sends nothing would otherwise hold the human's connection open on
  // a loading screen with no end.
  function armReconfigurationTimer () {
    clearReconfigurationTimer()
    const timeoutMs = cfg.transfer.reconfigureTimeoutMs
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || typeof clock?.setTimeout !== 'function') return
    const deadline = (clock?.now?.() ?? Date.now()) + timeoutMs
    const attemptId = move.attemptId
    move.setDeadline(deadline)
    reconfigurationTimer = clock.setTimeout(() => {
      reconfigurationTimer = null
      // #628: a late callback from an earlier move or an earlier arm cannot
      // touch the record. The attempt id and deadline tell the timers apart.
      if (move.attemptId !== attemptId || move.deadline !== deadline) return
      move.setDeadline(null)
      if (move.restorePending) {
        // The restore round never completed. The client is unrecoverable on
        // this connection, so it is detached rather than left frozen. The
        // coordinator releases every move-scoped view with its snapshot (#1258).
        log('reconfigurationRestoreTimeout', { timeoutMs })
        move.discard()
        try { frontLeg.end('transfer_restore_timeout') } catch { /* already gone */ }
        detachPlayer({ reason: 'transfer_restore_timeout' })
        return
      }
      log('reconfigurationTimeout', { kind: move.kind, timeoutMs })
      failTransfer({ reason: 'reconfigure_timeout' })
    }, timeoutMs)
    reconfigurationTimer?.unref?.()
  }

  function clearReconfigurationTimer () {
    move.setDeadline(null)
    if (reconfigurationTimer === null) return false
    clock?.clearTimeout?.(reconfigurationTimer)
    reconfigurationTimer = null
    return true
  }

  // A failed target ends the client's aborted configuration round from the
  // pre-transfer snapshot: the previous server's configuration frames, the
  // finish, and then (when the client is back in play) its state. Nothing
  // dials the old server for this: the snapshot is the state the client had.
  function restoreClientReconfiguration ({ snapshot } = {}) {
    if (!move.clientReconfiguring || !snapshot) return { replayed: 0 }
    let replayed = 0
    let finish = null
    for (const frame of snapshot.config ?? []) {
      if (frame.name === 'finish_configuration') { finish = frame; continue }
      if (!Buffer.isBuffer(frame.buffer)) continue
      if (!clientboundPolicy('configuration', frame.name).relay) continue
      // #1143: this round writes the cache's copy of a phase the client already had, so the
      // record says `replay` and keeps its body — the `s2c` record that filled the cache is
      // not the frame this client is being handed now.
      writeFrontRawCounted(frame.buffer, { state: 'configuration', name: frame.name }, { path: 'replay' }, () => {
        replayed++
        metrics.configFramesReconfigured++
      })
    }
    move.startRestoreReplay()
    // The restore round is a configuration round too. If the client never
    // answers its finish, the deadline ends it.
    armReconfigurationTimer()
    try {
      if (finish && Buffer.isBuffer(finish.buffer)) {
        writeFrontRaw(finish.buffer, { state: 'configuration', name: 'finish_configuration' }, { path: 'replay' })
      } else {
        // A session whose finish frame was never cached still has to end the
        // phase the client is in. The frame carries no fields, but it must go
        // out as the configuration packet: the leg builds the bytes because a
        // packet-object write is serialized against the client's current state,
        // and the play table's finish_configuration is a different packet
        // entirely (#87).
        const synthesized = typeof frontLeg.finishConfigurationFrame === 'function'
          ? frontLeg.finishConfigurationFrame()
          : null
        if (Buffer.isBuffer(synthesized)) {
          // #1143: the leg built these bytes, so the record says `synth` rather than `relay`.
          writeFrontRaw(synthesized, { state: 'configuration', name: 'finish_configuration' }, { path: 'synth' })
        } else {
          log('reconfigurationRestoreNoFinish', {})
        }
      }
    } catch (error) {
      log('reconfigurationRestoreFinishFailed', { error: String(error?.message ?? error).slice(0, 200) })
    }
    log('reconfigurationRestore', { frames: replayed, hadFinish: finish !== null })
    return { replayed }
  }

  // The client is back in play on the restored snapshot. Replay the state the
  // move rolled back to, then say why.
  function completeRestoreReplay () {
    if (!move.restorePending || !attached) return null
    frontPlayReady = true
    // Replay from the held snapshot, not the live cache: the cache is reset
    // when the restore's reconnect dials the configured backend, and the client
    // must still receive the state the move rolled back to.
    const outcome = replaySnapshot({
      name: attachedName ?? 'player',
      includeConfig: false,
      reason: 'transfer_restored',
      snapshot: move.snapshot
    })
    move.discard()
    log('reconfigurationRestored', { replayed: outcome.replayed, state: session.state })
    emit('reconfiguration_restored', { replayed: outcome.replayed })
    sendTransferRestoredNotice()
    return outcome
  }

  // Both halves are in: the client is back in play on its own connection and
  // the moved-to session sent its play login. The replay is the new session's
  // state, then the move is committed.
  function maybeCompleteReconfiguration ({ reason = null } = {}) {
    if (move.kind === null || move.targetLoginReady !== true || move.clientReconfiguring || !attached) return null
    // #87: the target's login can land before a single chunk frame does, and a
    // client released there is handed an empty world. The replay waits for the
    // first frame that carries terrain; the map_chunk branch of backendPlayFrame
    // retries this call for each one. The configuration deadline still bounds
    // the wait.
    if (cache.stats().chunkFrames === 0) {
      if (!reconfigurationWaitingWorld) {
        reconfigurationWaitingWorld = true
        log('reconfigurationWaitingWorld', { kind: move.kind, state: session.state })
      }
      return null
    }
    const kind = move.kind
    const name = attachedName ?? 'player'
    reconfigurationWaitingWorld = false
    clearReconfigurationTimer()
    frontPlayReady = true
    const outcome = replaySnapshot({ name, includeConfig: false, reason: reason ?? kind })
    const committed = move.commit()
    metrics.reconfigurationsCompleted++
    log('reconfigurationComplete', {
      kind,
      name,
      replayed: outcome.replayed,
      committed: committed.committed === true,
      state: session.state
    })
    emit('reconfiguration', { kind, replayed: outcome.replayed })
    return outcome
  }

  // The front leg reports the client answered the reconfiguration's finish
  // frame and is in play again (#22).
  function frontReconfigured ({ name = null, uuid = null } = {}) {
    if (move.restorePending) {
      move.clientFinishedConfiguration()
      clearReconfigurationTimer()
      const outcome = completeRestoreReplay()
      return { reconfigured: true, restored: true, replayed: outcome?.replayed ?? 0 }
    }
    if (move.kind === null) {
      log('reconfigurationIgnored', { reason: 'no_move_in_flight', name, uuid })
      return { reconfigured: false }
    }
    move.clientFinishedConfiguration()
    // The deadline stays armed: it now covers the wait for the target's play
    // login, which is what a client parked in play cannot end by itself.
    const outcome = maybeCompleteReconfiguration()
    return {
      reconfigured: true,
      replayed: outcome?.replayed ?? null,
      waitingForLogin: outcome === null
    }
  }

  // The target failed. The client keeps its connection and the pre-transfer
  // state goes back into the cache and (when it is in configuration) onto the
  // client. The session returns to its client and one reconnect goes back to
  // the configured backend.
  function failTransfer ({ reason = 'transfer_failed' } = {}) {
    if (move.kind === null) return { restored: false, reason: 'no_move' }
    const kind = move.kind
    const outcome = move.fail({ reason })
    if (outcome.failed !== true) return { restored: false, state: session.state }
    // #260/#628: the target's session ends here, so its body's cache goes with
    // it. The snapshot went back into the body the move started on, named by
    // the coordinator's origin. The client is on that state again, so the
    // session serves that body from now on. A reconfiguration is one body, so
    // nothing moves.
    if (activeBody !== move.origin) {
      cache.reset()
      activateBody(move.origin)
    }
    reconfigurationWaitingWorld = false
    // #87: the move owns no backend session past this point. The target's leg is
    // ended here so the reconnect back to the configured backend can dial — a
    // leg keeps its client until it is ended, and a connected leg refuses a new
    // target. The handover flag keeps its own end event from reading as the
    // next session faulting.
    legHandover = true
    try {
      backendLeg.end(`transfer_restored:${kind}`)
    } catch (error) {
      log('transferRestoreEndFailed', { error: String(error?.message ?? error).slice(0, 200) })
    }
    clearReconfigurationTimer()
    // #98: a pack the failed target pushed is not the server the client is
    // restored onto. The snapshot the client is put back on is a different
    // server's state, and the held pack dies with the target that sent it.
    pendingPacks.clear()
    // The reconnect this restore armed is a new backend session: its play
    // login is a real login and must re-send the human's client information.
    awaitingBackendLogin = true
    if (move.clientReconfiguring) {
      // The client is in configuration: finish the aborted round from the
      // snapshot before a notice can reach it.
      restoreClientReconfiguration({ snapshot: outcome.snapshot })
    } else if (move.clientLeftPlay) {
      // The client already answered the target's finish and holds the target's
      // registries, so its play state is not the previous server's. Open one
      // more configuration round and serve the snapshot through it.
      const started = frontLeg.startReconfiguration?.({ reason: 'transfer_restored' })
      if (started?.started === true) {
        move.startClientRound()
        frontPlayReady = false
        restoreClientReconfiguration({ snapshot: outcome.snapshot })
      } else {
        // No leg support for a second round: rebuild the world with the state
        // replay alone and say so.
        log('reconfigurationRestoreRefused', { reason: started?.reason ?? 'unsupported' })
        frontPlayReady = true
        replaySnapshot({
          name: attachedName ?? 'player',
          includeConfig: false,
          reason: 'transfer_restored',
          snapshot: outcome.snapshot
        })
        move.discard()
        sendTransferRestoredNotice()
      }
    } else {
      // The client never left play: it still shows the previous state, which
      // transfer.fail() just put back in the cache.
      frontPlayReady = true
      move.discard()
      sendTransferRestoredNotice()
    }
    metrics.reconfigurationsRestored++
    log('transferRestored', {
      kind,
      reason,
      state: session.state,
      clientConfiguration: move.clientReconfiguring,
      scheduled: outcome.scheduled === true
    })
    emit('transfer_restored', { kind, reason })
    return { restored: true, kind, snapshot: outcome.snapshot }
  }

  function sendTransferRestoredNotice () {
    const outcome = sendProxyNotice(TRANSFER_RESTORED_NOTICE, { reason: 'transfer_restored' })
    log('transferRestoredNotice', { sent: outcome.sent === true, kind: outcome.kind ?? null })
    return outcome
  }


  // Called by the front-leg adapter after gates 1+2 pass and Login Success
  // (forged puppet profile) has been sent. Replay via join-synth.
  // `includeConfig: false` omits the cached configuration replay prefix —
  // the live front leg owns the configuration phase and has already replayed
  // it (see docs/product-core.md); fakes keep the default (config included).
  // #16: the client attached while the backend connection was still in its
  // configuration phase. The front streams the puppet's configuration frames
  // to it; at the play login the session becomes attached; this is the
  // front's report that the client itself is in play and wants its replay.
  function attachConfiguringPlayer ({ name, uuid } = {}) {
    if (!backendConfiguring) {
      log('attachFailed', { reason: 'not_ready', uuid, name, configuring: true })
      emit('attach_failed', { username: name, reason: 'not_ready', phase: 'configuring' })
      return { attached: false, reason: 'not_ready' }
    }
    const attempt = session.attachAttempt({ uuid, name, configuring: true })
    if (!attempt.accepted) {
      log('attachFailed', { reason: attempt.reason, uuid, name, configuring: true })
      emit('attach_failed', attempt)
      return { attached: false, reason: attempt.reason }
    }
    attached = true
    attachedName = name ?? null
    attachedUuid = uuid ?? null
    frontPlayReady = false
    earlyAttach = { name, uuid }
    transferNoticeSent = false
    metrics.attaches++
    metrics.attachesConfiguring++
    telemetry.metric('monoplayer.attaches', 1, { player: name, phase: 'configuring' })
    log('attachConfiguring', { name, backendLogins: session.backendLogins })
    emit('attach_configuring', { name })
    // The client arrived in the middle of the puppet's configuration: frames
    // the backend already sent (the registry, the known packs) are only in the
    // cache, so replay them first and let the live stream carry the rest. The
    // finish frame stays with the core: it is the front's signal that the
    // client may leave configuration.
    for (const frame of cache.snapshot().config) {
      if (frame.name === 'finish_configuration') continue
      if (!clientboundPolicy('configuration', frame.name).relay) continue
      // Count only what actually reached the client: the front refuses a frame
      // whose state is not the client's own.
      //
      // #1143: the cache's copy of frames the backend already sent, written into a client
      // that arrived mid-phase, so the record says `replay`.
      writeFrontRawCounted(frame.buffer, { state: 'configuration', name: frame.name }, { path: 'replay' }, () => {
        metrics.configFramesRelayed++
      })
    }
    // #16: a held configuration gate is not sent here. This call-in runs during
    // the client's login phase, before the library writes Login Success, so a
    // configuration frame written now is read as a login packet. The front
    // reports the configuration phase through configuringReady, and the gate
    // goes out there.
    return { attached: true, configuring: true, replayed: metrics.configFramesRelayed }
  }

  // #99: the human's own body wears the puppet's skin.
  //
  // The front authenticates the client as the human, so the body it draws is the
  // human's own, while the relayed `player_info` lists the puppet and never the
  // human. A client resolves a player's skin from that player's `player_info`
  // entry and falls back to a vanilla default when it holds none, so the human's
  // own body renders steve, alex, or one of the 26.x defaults today.
  //
  // One `add_player` entry for the human's UUID carrying the puppet's textures
  // property is the whole fix, and it is the property the backend sent: the proxy
  // holds no skin of its own and invents none. The entry carries no
  // `update_listed` action, so the tab list does not gain a second line beside
  // the puppet's.
  //
  // #134: the property is the one the puppet's own entry carries, chosen by the
  // UUID the config resolved for the account. One frame can list the whole tab
  // list, so an entry chosen by position is whoever the backend listed first.
  //
  // The client needs no signature on this property: `PlayerInfo.createSkinLookup`
  // asks for a secure property only for players other than the one it controls,
  // which is why the human's own UUID accepts the puppet's signature as-is (and an
  // unsigned copy of it too). Measured on a real 26.2 client through the dev lane:
  // testdata/skin-verdict.md.
  //
  // #614: who a skin frame is owed to, and which player it names.
  //
  // Two entries, one rule. The body's entry names the puppet, because the puppet is the
  // player the body is, and every channel of the body receives it. A client draws a
  // player from that player's `player_info` entry, and a spectator lands on a body whose
  // own stream stopped carrying the puppet's entry long ago: the relayed frame is
  // ordinary state in the cache's generic ring, and a live session evicts that ring in
  // about ninety seconds (#218's shape, measured in test/service/spectate.test.js). One
  // packet for the whole body, so it is written with no channel.
  //
  // The driver's entry is #99's frame and it names the driver's own player: the client
  // draws the body it controls from the entry that names that player, and the measured
  // client resolved the puppet's skin from it (testdata/skin-verdict.md). It is owed
  // once per play state, because an entry the client holds wins over a later
  // `add_player` for the same UUID (#134), and it reaches every channel because the
  // core does not hold the driver's channel id (#525).
  //
  // A spectator is owed the first and never the second. #516 wrote an entry naming each
  // spectator, carrying the puppet's textures, and that put the puppet's skin on a body
  // the spectator's own client draws for itself.
  //
  // #618: and the spectator is owed an entry of its own, which is neither of these two.
  // #614's rule was "no entry names a spectator's own player", and a client with no
  // entry for its own UUID resolves `DefaultPlayerSkin.get(uuid)`: a vanilla default,
  // measured in testdata/skin-verdict.md, and not the account's skin the ticket asked
  // for. The rule this code holds now is: an entry names the spectator, and it carries
  // the textures property the account's own hasJoined answer carried. Never the
  // puppet's: the property is the verified client's. The front is what supplies it,
  // because the front is where the account was verified, and `spectators` is what
  // holds it, one record per channel.
  //
  // #685: two writers read that one record, and neither keeps a copy: this one, on the
  // spectator's own channel, and the announcement below, on every other channel of the
  // body. A third party draws a player from the entry naming it, so a channel told about
  // a spectator is told that spectator's skin or it draws a vanilla default.
  function owedSkinEntries () {
    const owed = []
    if (canDeliverPlay()) {
      owed.push({ puppet: true, uuid: puppetSkin.uuid, name: puppetSkin.name })
    }
    if (isAttached() && frontPlayReady && !skinSent) {
      owed.push({ puppet: false, uuid: attachedUuid, name: attachedName })
    }
    return owed
  }

  // Refused in four states where the frame would be ignored or would claim a skin the
  // backend never sent. Two are ordinary and quiet, because nothing is owed and nothing
  // is missing: the switch is off, and the backend has sent no property. The other two
  // write a line, because a client is left without an entry and no later frame repairs
  // it: a profile the front or the backend did not name (`puppetSkinWithheld`), and a
  // packet that could not be built or a write the leg could not deliver (both
  // `puppetSkinRefused`).
  function sendPuppetSkin ({ reason = 'attach' } = {}) {
    if (!cfg.skin.showPuppetSkin) return
    if (puppetSkin === null) return
    const signed = typeof puppetSkin.property.signature === 'string'
    for (const entry of owedSkinEntries()) {
      if (entry.uuid == null || entry.name == null) {
        // A profile nobody named cannot be given an entry, and no later frame repairs
        // it. One line per player, because each is a client left without a skin for the
        // rest of the connection.
        log('puppetSkinWithheld', { name: entry.name ?? null, reason: 'no_identity', puppet: entry.puppet })
        continue
      }
      let packet
      try {
        packet = skinPlayerInfoPacket({ uuid: entry.uuid, name: entry.name, property: puppetSkin.property })
      } catch (error) {
        metrics.skinFramesRefused++
        log('puppetSkinRefused', {
          reason: 'packet',
          error: String(error?.message ?? error).slice(0, 200),
          puppet: entry.puppet
        })
        continue
      }
      let delivered
      try {
        delivered = writtenOutcome(writeFrontPacket(SKIN_FRAME, packet, { synth: true, channel: null }))
      } catch (error) {
        metrics.skinFramesRefused++
        log('puppetSkinRefused', {
          reason: 'write_failed',
          error: String(error?.message ?? error).slice(0, 200),
          puppet: entry.puppet
        })
        continue
      }
      // No selected channel wrote the frame, so it reached nobody. It is not marked sent,
      // because the body is still owed it, and the next pass is what writes it.
      if (delivered === false) {
        metrics.skinFramesRefused++
        log('puppetSkinRefused', { reason: 'write_failed', puppet: entry.puppet })
        continue
      }
      // #99's fact is kept per play state. The body's entry is not: it is written on
      // every pass, because each pass is a channel that has just been handed a body.
      if (!entry.puppet) skinSent = true
      metrics.skinFramesWritten++
      telemetry.metric('monoplayer.skin.frames', 1, { player: entry.name })
      log('puppetSkinSent', { name: entry.name, reason, signed, puppet: entry.puppet })
      emit('puppet_skin', { name: entry.name, signed, puppet: entry.puppet })
    }
  }

  // #618: one `add_player` entry naming a spectator's own player, carrying the
  // textures property its account's hasJoined answer carried.
  //
  // It is the spectator's channel's alone, unlike the body's entry above: this frame
  // is about the client's own body, and a second client's play state is a different
  // player. A client draws a body from the entry that names it, so this is the entry
  // that makes a spectator's own player wear its own account's skin instead of the
  // vanilla default a client resolves without one (testdata/skin-verdict.md).
  //
  // #685: the property is read off the `spectators` record and not passed in, because
  // that record is its one home. The announcement `entryFor` builds reads the same
  // record for the same player on every other channel of the body, and two readers of
  // one record cannot disagree about a skin.
  //
  // The property is the front's, never the puppet's and never the proxy's: this
  // function invents nothing, and a spectator whose answer carried no property gets
  // no entry at all rather than an entry that claims a skin nobody sent. That is the
  // other half of the ticket's rule, and it is why a lane on the offline legs writes
  // nothing here unless it was handed the properties.
  //
  // The switch is the one switch for skin entries: with `skin.showPuppetSkin` off the
  // proxy writes none, and that includes this one (docs/transparency.md).
  function sendSpectatorSkin ({ channel = null } = {}) {
    if (!cfg.skin.showPuppetSkin) return false
    if (typeof channel !== 'string' || channel === '') return false
    const spectator = spectators.get(channel)
    if (spectator === undefined) return false
    const { name = null, uuid = null, skin = null } = spectator
    if (skin === null) return false
    if (uuid == null || name == null) {
      // A profile the front did not name is a client left on a vanilla default, and no
      // later frame repairs it. One line, because each is one client.
      log('spectatorSkinWithheld', { channel, name, reason: 'no_identity' })
      return false
    }
    let packet
    try {
      packet = playerInfoEntry({ uuid, name, property: skin })
    } catch (error) {
      metrics.skinFramesRefused++
      log('spectatorSkinRefused', {
        channel,
        name,
        reason: 'packet',
        error: String(error?.message ?? error).slice(0, 200)
      })
      return false
    }
    let delivered
    try {
      delivered = writtenOutcome(writeFrontPacket(SKIN_FRAME, packet, { synth: true, channel }))
    } catch (error) {
      metrics.skinFramesRefused++
      log('spectatorSkinRefused', {
        channel,
        name,
        reason: 'write_failed',
        error: String(error?.message ?? error).slice(0, 200)
      })
      return false
    }
    // No written outcome reached the channel: the client that landed is gone or the write
    // was refused, and there is nothing left to repair.
    if (delivered === false) {
      metrics.skinFramesRefused++
      log('spectatorSkinRefused', { channel, name, reason: 'write_failed' })
      return false
    }
    metrics.skinFramesWritten++
    telemetry.metric('monoplayer.skin.frames', 1, { player: name })
    log('spectatorSkinSent', { channel, name })
    return true
  }

  // The next play state holds no `player_info` entry, so it is owed the skin
  // frame again. An attach is a fresh connection. A reconfiguration is a new
  // `ClientPacketListener`, whose entry map starts empty. Either way the entry
  // the last frame created is gone, and `putIfAbsent` will not restore it.
  function forgetPuppetSkin () {
    skinSent = false
  }

  // #1244: the leg answers one outcome per selected channel when asked; a legacy leg
  // (the fake, or a test double) still answers a boolean or nothing, which is read as a
  // written frame or a refusal as it always was.
  function normalizeWriteOutcomes (result) {
    if (Array.isArray(result)) return result
    if (result && typeof result === 'object' && typeof result.outcome === 'string') return [result]
    if (result === false) return [writeOutcome(null, WRITE_OUTCOMES.REFUSED)]
    return [writeOutcome(null, WRITE_OUTCOMES.WRITTEN)]
  }

  function writeFrontRaw (buffer, meta, options = {}) {
    return normalizeWriteOutcomes(frontLeg.writeRaw(buffer, meta, { ...options, outcomes: true }))
  }

  function writeFrontPacket (name, packet, options = {}) {
    return normalizeWriteOutcomes(frontLeg.write(name, packet, { ...options, outcomes: true }))
  }

  function writtenOutcome (outcomes) {
    return outcomes.some(outcome => outcome.outcome === WRITE_OUTCOMES.WRITTEN)
  }

  // #1244: a write that may settle later from the front leg's reconfiguration queue.
  // `onWritten` runs exactly once, now for an immediate written outcome or on the
  // flush that settles a queued attempt. `written` says whether it had written by
  // the time this call returned.
  function writeFrontRawCounted (buffer, meta, options = {}, onWritten = null, onRefused = null) {
    let written = false
    let refusedCounted = false
    let pendingQueued = 0
    let firstRefused = null
    const maybeRefused = () => {
      if (written || refusedCounted || pendingQueued > 0 || firstRefused === null) return
      refusedCounted = true
      onRefused?.(firstRefused)
    }
    const settle = outcome => {
      if (outcome?.outcome === WRITE_OUTCOMES.WRITTEN) {
        if (!written) {
          written = true
          onWritten?.()
        }
        return
      }
      if (outcome?.outcome === WRITE_OUTCOMES.REFUSED && firstRefused === null) {
        firstRefused = outcome
      }
    }
    const onSettle = outcome => {
      if (outcome?.outcome === WRITE_OUTCOMES.WRITTEN || outcome?.outcome === WRITE_OUTCOMES.REFUSED) {
        if (pendingQueued > 0) pendingQueued--
      }
      settle(outcome)
      maybeRefused()
    }
    const outcomes = writeFrontRaw(buffer, meta, { ...options, onSettle })
    pendingQueued = outcomes.filter(outcome => outcome?.outcome === WRITE_OUTCOMES.QUEUED).length
    for (const outcome of outcomes) {
      if (outcome?.outcome === WRITE_OUTCOMES.WRITTEN) settle(outcome)
    }
    if (!written) {
      for (const outcome of outcomes) {
        if (outcome?.outcome === WRITE_OUTCOMES.REFUSED) {
          settle(outcome)
          break
        }
      }
      maybeRefused()
    }
    return { outcomes, written }
  }

  // #1244: one replay frame's per-channel outcomes, tallied and logged in one place.
  // Every outcome is counted; a frame written to one channel and withheld from another
  // contributes to both counts rather than hiding one behind the other.
  function tallyReplayOutcomes (outcomes, { name, channel = null, reason, frame }) {
    const tally = { written: 0, queued: 0, withheld: 0, refused: 0 }
    for (const outcome of outcomes) {
      if (outcome.outcome === WRITE_OUTCOMES.WRITTEN) {
        tally.written++
        continue
      }
      if (outcome.outcome === WRITE_OUTCOMES.QUEUED) {
        tally.queued++
        continue
      }
      const targetChannel = outcome.channel ?? channel
      if (outcome.outcome === WRITE_OUTCOMES.WITHHELD) {
        tally.withheld++
        log('replayFrameWithheld', {
          name,
          reason,
          frame,
          channel: targetChannel,
          withheld: outcome.reason
        })
        continue
      }
      tally.refused++
      log('replayFrameRefused', {
        name,
        reason,
        frame,
        channel: targetChannel,
        ...(outcome.reason === null || outcome.reason === undefined ? {} : { outcomeReason: outcome.reason }),
        ...(outcome.error === null || outcome.error === undefined ? {} : { error: outcome.error })
      })
    }
    return tally
  }

  // One frame of a synthesized replay, on the body's channels or on one of them
  // (#269): a position is a library packet the leg writes, everything else is the
  // cached bytes. The attach replay and the spectator's take the same shape, so the
  // two cannot disagree about which frames are packets.
  //
  // #1138: `replay: true` is what tells the front leg's last-write gate that this write is
  // a replay, because a `cache_only` frame may not cross to a client any other way. This
  // function is the only writer of a replayed play frame, so this line covers every replay
  // origin at once:
  //
  //   - the warm attach, the spectator landing, and the restore the front reports
  //     (`completeRestoreReplay`), which the leg starts from its own call-ins.
  //   - `replayPendingEarly`, `maybeCompleteReconfiguration` and `failTransfer`'s own
  //     replay, which a backend frame, a backend login or the reconfiguration timer
  //     starts, so the leg never sees them.
  //
  // A new origin writes through here, and test/legs/cache-only-gate.test.js holds this
  // function to the one raw write and the replay marker (#602, #1138).
  function writeSynthFrame (frame, { channel = null } = {}) {
    if (frame.synth === 'position') {
      return normalizeWriteOutcomes(frontLeg.write(frame.name, frame.packet, { synth: true, channel, outcomes: true }))
    }
    return normalizeWriteOutcomes(frontLeg.writeRaw(
      frame.buffer,
      { state: 'play', name: frame.name, replay: true },
      { channel, outcomes: true }
    ))
  }

  // #1244: one pass over a synthesized replay for one channel scope. Every frame's
  // per-channel outcomes are tallied here once, so the attach and spectator records
  // cannot disagree about a written, queued, withheld or refused frame. `frames` is the
  // total written outcomes; `replayed` leaves the invented position out.
  function replayOutcomesFor (frames, { name, channel = null, reason }) {
    let written = 0
    let replayed = 0
    let queued = 0
    let withheld = 0
    let refused = 0
    for (const frame of frames) {
      let outcomes = null
      let error = null
      try {
        outcomes = writeSynthFrame(frame, channel === null ? {} : { channel })
      } catch (thrown) {
        error = String(thrown?.message ?? thrown).slice(0, 200)
      }
      if (error !== null) {
        refused++
        log('replayFrameRefused', {
          name,
          ...(channel === null ? {} : { channel }),
          reason,
          frame: frame.name,
          error
        })
        // #738: and it is not offered again. This loop is one synchronous turn, so no cause
        // of a refusal can change between two of its writes, and a retry that waited long
        // enough to be answered differently would write out of order into a join whose order
        // is the point (docs/adr/a-refused-replay-frame-is-not-retried.md).
        continue
      }
      const tally = tallyReplayOutcomes(outcomes, { name, channel, reason, frame: frame.name })
      written += tally.written
      if (frame.synth !== 'position') replayed += tally.written
      queued += tally.queued
      withheld += tally.withheld
      refused += tally.refused
    }
    return { frames: written, replayed, queued, withheld, refused }
  }

  // --- #635: the puppet as a player entity, on every channel but its own ---
  //
  // A client draws another player from a `player_info` entry *and an entity for that
  // UUID*, and a Minecraft server never sends a client its own player entity. The body's
  // own stream therefore carries no spawn for the puppet, and a spectator's world held a
  // tab list line and nobody standing in it. #614 gave every channel the entry; this is
  // the body that goes with it.
  //
  // The module owns the order, the entity identity and the coalescing
  // (src/core/virtual-players.js). What is here is the delivery: the world it reads, the
  // roster it may write to, and the counters that say what a client was told. A frame the
  // leg could not deliver is not counted in those, because a number there is frames that
  // reached a socket; it is a refusal, and `virtualPlayersRefused` is the field that says so.
  //
  // #636: the roster is every channel of the body, and the players are two sources.
  //
  // The driver's channel speaks for the puppet itself, so the module's own rule — a channel
  // is never told about the player it speaks for — is what keeps the driver from being handed
  // a second copy of the body it already controls. The core holds no driver channel id
  // (#525), so it is read from the front's registry, the one place a channel id exists: the
  // renderer writes one frame per channel, which is what lets a report name who was told
  // what, and a write that names nobody cannot say that.
  //
  // The second position source is a spectator's own client: #269 drops its frames at the
  // front, and the front hands this module the pose out of them. A spectator that has not
  // moved keeps the pose the proxy put it at.
  const virtualPlayers = createVirtualPlayers({
    world: {
      players () {
        // Nothing to spawn until a play state is being delivered, and a player the config
        // resolved no UUID for is a player the proxy cannot name.
        if (!canDeliverPlay()) return []
        const players = []
        const uuid = cfg.puppet.uuid ?? null
        if (typeof uuid === 'string' && uuid !== '') {
          players.push({ uuid, name: cfg.puppet.username ?? null, pose: session.currentPose })
        }
        for (const spectator of spectators.values()) {
          // A player the proxy cannot name cannot be announced, and a client refuses a body it
          // holds no entry for: a nameless spectator would be a spawn the client throws away,
          // counted as told. Nothing is drawn for it until the front names it.
          if (typeof spectator.uuid !== 'string' || spectator.uuid === '') continue
          if (typeof spectator.name !== 'string' || spectator.name === '') continue
          if (spectator.pose === null || spectator.pose === undefined) continue
          // #685: the skin goes with the row, because the row is what `entryFor` reads
          // when it announces this player to another channel. It is the same record the
          // spectator's own entry is written from, so the two cannot disagree.
          players.push({
            uuid: spectator.uuid,
            name: spectator.name,
            pose: spectator.pose,
            skin: spectator.skin ?? null
          })
        }
        return players
      }
    },
    channels: () => channelRoster(),
    // #636: the entry a client needs before it places a body. The puppet's is #614's, and
    // this answers null for it. A spectator's carries the name and the skin #618 gave it,
    // and #685 is the reason: this frame tells one channel about another client's body, and
    // a client with no property in that entry draws a vanilla default. The property is read
    // off the spectator's own record, the one `sendSpectatorSkin` writes its own entry from,
    // so a spectator wears one skin on every channel of the body.
    entryFor: playerEntry,
    // A player entity type belongs to a protocol version, and a lane pinned to one must not
    // draw the other's body. The config's version is the pin every leg reads.
    entityType: playerEntityTypeFor(cfg.version)
  })

  // Every channel of the body, with the player it speaks for: the driver's is the puppet,
  // and a spectator's is itself. Read at every sweep, so a channel that opened or closed is
  // a channel this answer already knows about.
  function channelRoster () {
    const roster = []
    const uuid = cfg.puppet.uuid ?? null
    const driver = driverChannelId()
    if (driver !== null && typeof uuid === 'string' && uuid !== '') roster.push({ id: driver, uuid })
    for (const [id, spectator] of spectators) roster.push({ id, uuid: spectator.uuid ?? null })
    return roster
  }

  // The one fact about the driver the core cannot otherwise name. A channel is the front
  // leg's record (src/core/channels.js) and the core holds none of its own (#525), so this
  // reads the registry the leg publishes. A leg without one reports no driver, and the
  // renderer then tells the spectators about each other and nobody about the driver.
  function driverChannelId () {
    const held = frontLeg?.channels
    if (!Array.isArray(held)) return null
    // The first driver, with no body test: a leg serves one body at a time (#259), and the
    // leg's own delivery fan-out picks its driver the same way (src/legs/live-front.js,
    // `deliveryTargets`). A leg per body is #1048.
    for (const channel of held) {
      if (channel?.role !== CHANNEL_ROLES.DRIVER) continue
      return typeof channel.id === 'string' && channel.id !== '' ? channel.id : null
    }
    return null
  }

  // The announcement of one virtual player, or null for the player this session's own skin
  // path writes. Neither failure throws: the body is still owed to every other player, and a
  // throw here would end the sweep for all of them. Both write one line, because a client that
  // holds no entry drops the body that follows it and no later frame repairs that.
  function playerEntry (player = {}) {
    // #614's skin path announces the puppet, and one entry written twice for one UUID is a
    // race the client resolves by keeping whichever came first, so this answers null for it.
    if (sameUuid(player.uuid, cfg.puppet.uuid)) return null
    const uuid = player.uuid
    const name = player.name
    if (typeof uuid !== 'string' || uuid === '' || typeof name !== 'string' || name === '') {
      log('virtualPlayerAnnounceRefused', { reason: 'no_identity', uuid: uuid ?? null, name: name ?? null })
      return null
    }
    // #685: one switch for every entry carrying a skin (`skin.showPuppetSkin`), so an
    // entry written with it off claims none, and the body is still announced. The record
    // holds a property the builder takes or none at all (`spectateView` drops what it would
    // refuse), because a client drops a spawn whose UUID it holds no entry for: a bad
    // property that cost the entry would cost the body, which is worse than a default skin.
    const property = cfg.skin.showPuppetSkin ? player.skin ?? null : null
    try {
      return { name: SKIN_FRAME, packet: playerInfoEntry({ uuid, name, property }) }
    } catch (error) {
      metrics.virtualPlayersRefused++
      log('virtualPlayerAnnounceRefused', {
        reason: 'packet',
        uuid,
        name,
        error: String(error?.message ?? error).slice(0, 200)
      })
      return null
    }
  }

  // #636: a spectator's own client moved. The frame is dropped at the front like every
  // spectator frame (#269); this is the pose out of it, and the body's other channels are
  // drawn from that. One sweep per frame, so the renderer's own window decides what is
  // written: a burst of twenty poses a second is at most one move per channel per tick.
  function spectatorPose ({ channel = null, name = null, data = null } = {}) {
    if (typeof channel !== 'string' || channel === '') return { recorded: false, reason: 'no_channel' }
    const spectator = spectators.get(channel)
    if (spectator === undefined) return { recorded: false, reason: 'not_a_spectator' }
    const pose = capturePose(spectator.pose ?? session.currentPose, name, data ?? {})
    spectators.set(channel, { ...spectator, pose })
    if (canDeliverPlay()) writeVirtualPlayers({ reason: 'spectator_movement' })
    return { recorded: true, pose }
  }

  // The counter each kind of virtual-player frame is counted in. One table, so a frame kind
  // the module adds is a row here rather than a fourth branch in the loop below.
  const VIRTUAL_PLAYER_COUNTERS = Object.freeze({
    entry: 'virtualPlayersAnnounced',
    spawn: 'virtualPlayersSpawned',
    move: 'virtualPlayersMoved',
    despawn: 'virtualPlayersDespawned'
  })

  // What the spectators are owed now, written where it goes. One sweep per moment the
  // world changes: a spectator landing, a pose the puppet's own client sent, a backend
  // teleport, and a world change.
  function writeVirtualPlayers ({ reason = 'movement' } = {}) {
    const updates = virtualPlayers.owed({ at: clockNow() })
    let written = 0
    for (const update of updates) {
      for (const frame of update.frames) {
        let outcomes
        try {
          outcomes = writeFrontPacket(frame.name, frame.packet, { channel: update.channel })
        } catch (error) {
          metrics.virtualPlayersRefused++
          log('virtualPlayerRefused', {
            reason,
            channel: update.channel,
            frame: frame.name,
            error: String(error?.message ?? error).slice(0, 200)
          })
          // The channel still has a client, so what it was owed is owed again: the next pass
          // destroys the id it never received a body for, and spawns it again.
          virtualPlayers.forget({ channel: update.channel })
          continue
        }
        // #736: the leg answers one outcome per selected channel. A frame no channel wrote
        // is counted here, and the receipt names why. `write_threw` carries the thrown error
        // and lands where a throw does, on the same counter and line (#739, docs/telemetry.md).
        // A plain refusal does not forget the entity. Re-owing would climb this counter once
        // per sweep on a channel the front no longer reports, which `owed()` already drops.
        // The two causes where the client is still there are the cost of that. They are #800.
        // A throw is different. The channel still has a client, so the next pass destroys the
        // id it never received a body for. Then it spawns it again.
        if (!writtenOutcome(outcomes)) {
          const refused = outcomes.find(outcome => outcome?.outcome === WRITE_OUTCOMES.REFUSED)
          const threw = refused?.reason === 'write_threw'
          metrics.virtualPlayersRefused++
          log('virtualPlayerRefused', {
            reason,
            channel: update.channel,
            frame: frame.name,
            ...(threw ? { error: String(refused.error ?? 'write_threw').slice(0, 200) } : {})
          })
          if (threw) virtualPlayers.forget({ channel: update.channel })
          continue
        }
        written++
        metrics[VIRTUAL_PLAYER_COUNTERS[frame.kind]]++
        // One line per entry, per spawn and per despawn: a move is the one frame here that
        // arrives at the body's own rate, and a record per move is a record per frame. The
        // line names the channel, which is the half of the report a counter cannot carry
        // (no metric names a channel, docs/telemetry.md).
        if (frame.kind === 'move') continue
        log('virtualPlayerWritten', { reason, channel: update.channel, frame: frame.name })
      }
    }
    return written
  }

  // Replay a snapshot's join prefix and warm state: the attach path, a
  // reconfiguration, or a restore after a failed move. A supplied snapshot is
  // replayed instead of the live cache's.
  function replaySnapshot ({ name, includeConfig = true, reason = 'attach', snapshot = null } = {}) {
    // #218: the record this attach leaves behind says how long it took, which is
    // the one thing about an attach a count cannot show.
    const startedAt = clock?.now?.() ?? Date.now()
    // #134: Excalia moves the puppet mid-session, so a client that re-entered
    // play arrives here owed the frame again.
    forgetPuppetSkin()
    // #1030: the state this replay is built from is the cache's snapshot plus the player
    // entries the cache may not keep. The holder joins them, so the replay, the attach record
    // and the published cut all read one value.
    const source = pendingPlayerInfo.forReplay(snapshot ?? cache.snapshot())
    // #683: the pose is read once, here, and it is the one this replay is built
    // from and publishes. A lane used to read it a second time around the call,
    // which was the same value only because the call is one synchronous turn.
    const pose = session.currentPose
    const synthesized = synthAttach({
      snapshot: source,
      pose,
      teleportId: frontTeleportSeq,
      includeConfig
    })
    frontTeleportSeq = synthesized.teleportId

    // #717, #739, #1125, #1244: `replayOutcomesFor` tallies one outcome per selected
    // channel for each frame. Only a written outcome is a replayed frame. Queued, withheld
    // and refused outcomes are counted apart, and a withheld or refused outcome is logged on
    // its own line. A write that throws is the same event for the client as a refusal,
    // because the frame did not leave (`docs/telemetry.md`).
    //
    // Attempting the rest of the stream is the decision, and this is where it lives. A
    // dead socket does not throw on this path: the library returns and the frame is
    // dropped, and what throws is the writable's own argument check, upstream of the
    // socket (`Client.writeRaw` in `minecraft-protocol`). So a throw cannot say the
    // client is gone. Ending the stream on it would infer that from an error which
    // cannot report it, and `refused` would then say one frame lost out of a stream that
    // died. Attempting every frame says what the client is actually missing.
    //
    // The record below is written either way, which is the half of #739 that leaves no
    // trace when it is missing. `log('attach', ...)` reports what happened, so it cannot
    // move above the thing it reports. It is guaranteed instead by containing every throw
    // above it: this loop, and the four stages after it, which each catch their own leg
    // call already. A `finally` around the tail would reindent it and change nothing
    // else, because those four are the only throws it could catch.
    const { replayed, queued, withheld, refused } = replayOutcomesFor(synthesized.frames, { name, reason })
    metrics.framesReplayed += replayed
    metrics.replayFramesQueued += queued
    metrics.replayFramesWithheld += withheld
    metrics.replayFramesRefused += refused
    metrics.positionsSynthesized += synthesized.counts.synthesized
    telemetry.metric('monoplayer.replay.frames', replayed, { player: name })

    // #18: the human is now the one playing, so their client information goes
    // to the server with the backend cap this session already learned.
    sendClientSettings(reason === 'attach' ? 'attach' : 'early_attach')

    // #99: and the client now draws the human's own body, so the puppet's skin
    // goes on it. After the replay, because the frame is client state the replay
    // does not carry.
    // #134: the heartbeat counts no refusal for a frame that was never attempted,
    // which is how a played body lost its skin without a trace, so the call is
    // unconditional and the refusal is the line.
    sendPuppetSkin({ reason })

    // #218: what this attach offers, read before the two resends answer it, and
    // what they then write. `answered` and `relayed` would be 0 by construction
    // here, because the record is written before the client can answer anything.
    // The record carries the holder's size and the resend's own count instead.
    // A dialog holder keeps one dialog at a time, so its size is 0 or 1.
    const dialogHeld = pendingDialog.held ? 1 : 0
    const packHeld = pendingPacks.list('play').length

    // #16: a dialog that was waiting for a client goes after the replay, so the
    // client is in play when the screen opens.
    const dialogResent = resendPendingDialog('play').sent === true ? 1 : 0
    // #98: and the packs this connection holds go right beside it, so a
    // reattaching client gets the pack the backend sent once and never repeats.
    const packResent = resendPendingPacks('play').sent

    // #218: one record per attach, and this is the only place one is written.
    // `replaySummary` reads the same snapshot and the same `replayFrames` order
    // the replay above just used, after `synthAttach` accepted it, so a snapshot
    // that could not be replayed never reaches it. Nested values arrive flattened
    // as one string attribute on the OTLP path (docs/telemetry.md).
    log('attach', {
      name,
      reason,
      // #717, #1125, #1244: the cached frames with a written outcome, and every outcome
      // that was not written: queued, withheld, refused or thrown on (#739). Outcomes are
      // disjoint per selected channel, and `synthesizedPositions` says what was invented
      // either way.
      replayed,
      queued,
      withheld,
      refused,
      synthesizedPositions: synthesized.counts.synthesized,
      skippedLegOwned: synthesized.counts.skipped,
      includeConfig,
      backendLogins: session.backendLogins,
      pose,
      tookMs: (clock?.now?.() ?? Date.now()) - startedAt,
      ...replaySummary(source, { includeConfig }),
      dialogs: { held: dialogHeld, resent: dialogResent },
      packs: { held: packHeld, resent: packResent }
    })
    // #683: the attach this core performed, published at the end of the replay so no
    // lane derives the cut. Only the two reasons that are a client's own join are an
    // attach: the warm play login (`attach`) and a client that attached during the
    // puppet's configuration (`early_attach`, replayed at its login or once the
    // backend warmed). Everything else this function replays is a client already in
    // play whose state a move is restoring, and that is not an attach: it keeps the
    // event it already has (`reconfiguration`, `reconfiguration_restored`,
    // `transfer_restored`), so a listener needs no filter and the live lane, which
    // follows moves, publishes nothing here.
    //
    // `snapshot` and `pose` are the two arguments `synthAttach` was handed and
    // `frames` is the list it built, so the published cut is the value the replay used
    // rather than a copy a caller took around the call. `frames` stays the replay this
    // attach was built from, refusals included (#717): a parity rung derives what the
    // client should have decoded from it, so filtering it would make a client with a
    // hole match every rung that compares the two. `replayed`, `queued`, `withheld` and
    // `refused` count the outcomes for those frames.
    // `snapshot` is a value and not a view of the cache: it stays the state this
    // replay was built from as later traffic arrives (#597 keeps the cache's own
    // reading on `laneState`).
    if (reason === 'attach' || reason === 'early_attach') {
      emit('attach', {
        name,
        reason,
        replayed,
        queued,
        withheld,
        refused,
        frames: synthesized.frames,
        snapshot: source,
        pose
      })
    }
    return { attached: true, replayed, frames: synthesized.frames, snapshot: source }
  }

// --- #258: the landing, from the claim to the body ---

  // #260: the body this session serves, and so the cache it writes. Every frame
  // the backend leg delivers belongs to the body the session dialled. The binding
  // is made at the dial, the only place that knows which body the next frame
  // belongs to. The leg holds one connection, so one body is live at a time: a
  // frame can only be the body that connection serves. Two live bodies wait on a
  // leg per body (#1048). Delivery is a channel's (#269). A body the
  // session already serves is the same binding: one body, one cache, whichever
  // path named it.
  // #260: the body the leg is pointed at, read from the leg rather than assumed.
  // A claim and a move activate their body where they dial. The orchestrator also
  // dials a target of its own: the backend the deployment configures, on a detached
  // reconnect. That names no move, so the first frame of the session is where the
  // core learns which body it serves. A leg that cannot name its target leaves the
  // binding alone.
  function syncDialledBody () {
    const target = backendLeg.target
    if (target === null || typeof target?.host !== 'string' || !Number.isInteger(target?.port)) return cache
    return activateBody(bodyKeyFor(target))
  }

  // #260: one body key, from the server a dial names. A claim, a move and a first
  // frame all ask this, so one server cannot be spelled two ways.
  function bodyKeyFor (target) {
    return pickSlug(target.host + ':' + target.port)
  }

  // #1116: a move may be replaced when it holds no snapshot. A restore can set the
  // phase idle before its snapshot is released, and discard clears the snapshot
  // while the restore's cache reset is still owed. The snapshot decides whether
  // there is state to keep.
  function moveCanBeReplaced () {
    return move.snapshot === null
  }

  function activateBody (body) {
    if (activeBody === body) return cache
    activeBody = body
    cache = bodies.cacheFor(body)
    // The coordinator keeps the move it started, because the record holds the
    // snapshot a failed target is restored to (#22). That covers the move in
    // flight and the restore still waiting for its dial. #1116: the restore's
    // reconnect calls claimRestore, which sets the phase to idle while the held
    // snapshot is still owed to the client, so a frame from that reconnect can
    // activate another body. Keep the move while it holds a snapshot.
    if (moveCanBeReplaced()) {
      move = createTransfer({ session, cache })
    }
    log('bodyCache', { body, bodies: bodies.stats().count })
    return cache
  }

  // How long a claimed body has to reach the state an attaching player can be
  // released on (CLAIM_WARM_TIMEOUT_MS): its configuration and join prefix cached
  // and its play login landed. It is bounded because that player is on a loading
  // screen. A body that misses it gets the picker back rather than a promise
  // nobody keeps.

  // One wait on the injected clock. The core's default clock is inert, and an
  // inert clock cannot wait: the caller is told so instead of being held forever,
  // which is the difference between a refused landing and a hung one.
  function sleepOnClock (ms) {
    return new Promise(resolve => {
      if (typeof clock?.setTimeout !== 'function') return resolve(false)
      const handle = clock.setTimeout(() => resolve(true), ms)
      if (handle === null || handle === undefined) resolve(false)
    })
  }

  // The moment, on the injected clock. A core built without one cannot wait at
  // all, and the landing refuses rather than guessing at a wall clock it was not
  // given.
  function clockNow () {
    return typeof clock?.now === 'function' ? clock.now() : Date.now()
  }

  // The body is attach-ready when a warm attach would be accepted: its play login
  // has landed and its configuration and join prefix are in the cache. Those are
  // the conditions the warm attach gate reads, so a claim cannot release a client
  // that an ordinary attach would refuse. `marker` is the cache's warm state,
  // reported rather than inferred, and `forced` says whether this wait is what
  // pinned it: a reader can tell "the backend sent the batch" from "the grace
  // declared a backend that does not batch".
  async function awaitBodyWarm ({
    body = null,
    timeoutMs = CLAIM_WARM_TIMEOUT_MS,
    graceMs = CLAIM_WARM_GRACE_MS,
    pollMs = 50
  } = {}) {
    const startedAt = clockNow()
    const deadline = startedAt + timeoutMs
    for (;;) {
      const stats = cache.stats()
      const state = {
        state: session.state,
        marker: stats.warm === true,
        configFrames: stats.sizes.config,
        prefixFrames: stats.sizes.prefix,
        // The readings the startup, reconnect and transfer stages take for the same
        // question (`waitForReady` and `shouldForceWarm`). A chunk in the pre-warm prefix
        // is in the prefix, not in the chunk map, so `sizes.chunks` is 0 until a
        // body is warm and cannot answer "is there terrain". `chunkFrames` counts
        // whatever arrived; `deliverableChunks` is what the replay still delivers,
        // and it is the one the fallback below decides on (#399).
        chunkFrames: stats.chunkFrames,
        deliverableChunks: stats.deliverableChunks
      }
      if (session.isAttachReady() && stats.sizes.config > 0 && stats.sizes.prefix > 0) {
        return { attachReady: true, reason: null, forced: false, ...state }
      }
      // The fallback the startup and reconnect paths already take (#87). A body
      // that cached a join and never saw the marker is a backend that does not
      // batch, which on this product is a real Paper. Chunks are required, as on
      // the transfer stage: this releases a client into the body, and a client
      // released over an empty world falls.
      const forced = shouldForceWarm({
        hasConfig: stats.sizes.config > 0,
        hasPrefix: stats.sizes.prefix > 0,
        warm: stats.warm === true,
        deliverableChunks: stats.deliverableChunks
      }, { requireChunks: true })
      if (forced && clockNow() - startedAt >= graceMs) {
        const pinned = forceWarm({ cache, session })
        log('warmFallback', {
          stage: 'claim',
          body,
          forced: pinned.forced,
          state: session.state,
          configFrames: stats.sizes.config,
          prefixFrames: stats.sizes.prefix,
          chunkFrames: stats.chunkFrames,
          deliverableChunks: stats.deliverableChunks,
          afterMs: clockNow() - startedAt
        })
        return {
          attachReady: true,
          reason: null,
          forced: pinned.forced,
          ...state,
          marker: cache.stats().warm === true
        }
      }
      if (clockNow() >= deadline) return { attachReady: false, reason: 'body_not_warm', forced: false, ...state }
      const waited = await sleepOnClock(pollMs)
      if (!waited) return { attachReady: false, reason: 'no_wait', forced: false, ...state }
    }
  }

  // #1015: the address of the body the lane is serving, as the backend leg has it. A
  // refusal names this, because a body a transfer moved keeps its own name while the
  // server it is on changes (#889 spells the address). Null when the leg names none, so
  // a sentence falls back to the body's own name rather than inventing a host.
  function servingAddress () {
    const target = backendLeg?.target ?? claimDial?.target ?? null
    if (target === null || typeof target?.host !== 'string' || !Number.isInteger(target?.port)) return null
    return addressName(target.host, target.port)
  }

  // A granted claim asks for the body the frame named, and this is the only place
  // the puppet dials on a claim: with nobody claiming, nothing is connected (Q6).
  // One body at a time, because the session holds one backend connection. The
  // cache is already the body's (#260), and its delivery is a channel's (#269). A
  // body per connection waits on #1048. Losing the body afterwards is its
  // lifecycle, not this path.
  // A dial that never opened a session fails here, and a fault after the landing
  // is the reconnect machine's (#261).
  async function connectClaimedBody ({ body = null, server = null, target = null, name = null } = {}) {
    if (cfg.picker !== true) return { connected: false, reason: 'picker_off', body }
    // #1015: one body at a time, and the body a claim holds is the one that refuses.
    // The decision is the core's (src/core/body-availability.js, `bodyAvailability`), so
    // the dial and the sentence cannot answer it two ways. A body the session has let go
    // of, ended on request or lost with nobody claiming it, holds nothing, so the next
    // claim dials the server the player asked for.
    //
    // #1063: the two facts are the body the lane is on and the claim on that body, each
    // read from the one place it lives: `claimBodyId` names the body the lane says it
    // serves, and `claimHeldOnServedBody` asks the front's board whether anybody holds it.
    // A picker lane dials nothing before a claim does (Q6), so a lane with no dial and no
    // session is on no body at all, and it has nothing to give up.
    //
    // A name here is the name a claim names: the body a transfer moved keeps its own, while
    // the address it is on changes (#889), and the claim board is keyed by the body's name.
    // #1063: a watcher is the other client a body is not the lane's to take away from. A
    // body the transfer released a claim on keeps that claim while somebody watches it, so
    // this holds the same line for a watcher who arrived after the release.
    const openSession = claimDial !== null || backendSessionOpen
    const answer = bodyAvailability({
      body,
      served: openSession ? claimBodyId() : null,
      claimed: claimHeldOnServedBody(),
      watched: spectators.size > 0,
      state: session.state
    })
    if (!answer.available) {
      // The refusal carries both names a sentence needs: the body that holds the lane, and
      // the address it is on now. A body a transfer moved keeps its own name, so the two
      // are not the same string.
      const on = servingAddress()
      log('claimDialRefused', { body, reason: answer.reason, claimed: answer.held, claimedOn: on })
      return { connected: false, reason: answer.reason, body: answer.held, on }
    }
    // A body this session already dialled and has not given up on: either the wait
    // failed last time or the dial is still in flight. The second claim waits on it
    // rather than dialling over a live socket or refusing a client the picker just
    // offered, and a double click on Claim is one landing.
    const waitingOnSameBody = claimDial !== null && claimDial.body === body
    if (waitingOnSameBody) {
      log('claimWaitAgain', {
        body,
        host: claimDial.target.host,
        port: claimDial.target.port,
        state: session.state,
        name
      })
      return finishClaimLanding({ body, server, dial: claimDial.target, bodyWarm: await awaitBodyWarm({ body }) })
    }
    // #1063: the claim names the body this lane is on, so it is answered from the session the lane
    // has. Nothing is taken and nothing is dialled. A claim that landed on the lane's own body is
    // this case whenever its dial record is gone, and a followed transfer is the one that matters
    // here. The world the player asked for is the world the lane is in, because a move changes the
    // address a body is on and not the body (#889). A retarget is what the leg refuses over a live
    // socket. A redial would give a warm world up and buy it back cold.
    if (answer.onBody) {
      const dial = backendLeg?.target ?? null
      log('claimOnServedBody', {
        body,
        server,
        on: servingAddress(),
        state: session.state
      })
      return finishClaimLanding({ body, server, dial, bodyWarm: await awaitBodyWarm({ body }) })
    }
    // The dial the claim asks for, checked after the arm that makes no dial: a claim for the body
    // the lane is on needs no address of its own.
    if (target === null || typeof target?.host !== 'string' || !Number.isInteger(target?.port)) {
      log('claimDialRefused', { body, reason: 'no_target' })
      return { connected: false, reason: 'no_target', body }
    }
    // #1063: the lane is on a body no claim holds, so it is a body the lane can give up,
    // and this claim takes it. The player asked for this server, the lane is on another,
    // and nobody is in that one: a follower's body, or one whose player has left, is not a
    // reason to refuse the click that would take it. The end is the session's own
    // invariant, so a body a client stands in or a move is in flight over is refused there
    // and not predicted here.
    if (answer.takeOver) {
      const ended = endServedBody({ reason: CLAIM_TAKEOVER })
      if (ended.ended !== true) {
        // The address is the server the lane is on, as above (#1015).
        //
        // #1063: the refusal is the session's, not a second reading of its state. A client
        // stands in the body, or a move is in flight over it, and ending either would take a
        // world away from the client holding it. Its own word for why rides the record.
        const on = servingAddress()
        log('claimDialRefused', {
          body,
          reason: 'session_busy',
          state: session.state,
          sessionReason: ended.reason,
          claimedOn: on
        })
        return { connected: false, reason: 'session_busy', body, on }
      }
      // The record names both bodies: the one the lane gave up, and the one the player
      // asked for. A player who reads the row later sees why it moved.
      log('claimTakeover', { body, givenUp: ended.body, state: session.state, name })
    }
    const dial = { host: target.host, port: target.port }
    // A claim is a fresh login on a server that never saw the puppet: no transfer
    // handshake and no cookies from another body (#233's dialect split).
    try {
      backendLeg.setTarget(dial, { keepCookies: false, transfer: false })
    } catch (error) {
      metrics.claimDialsFailed++
      // #1063: the leg refused to be pointed at another server. That is a lane fault and not a
      // server that never answered, and the sentence a player reads is the lane's family for it.
      // The record keeps the leg's own word and its error, because that is what an operator reads
      // against the leg's log. The takeover above and the answer before it are what keep this from
      // being the answer to a claim after a transfer.
      log('claimDialRefused', {
        body,
        host: dial.host,
        port: dial.port,
        reason: 'target_refused',
        error: String(error?.message ?? error).slice(0, 200)
      })
      return { connected: false, reason: 'body_unreachable', body }
    }
    // #260: the body owns the cache, so the frames this dial brings land in this
    // body's cache and no other's. The body is the server the dial names, not the
    // label the front's row printed. A picker row's name is its address, so the two
    // agree, and a move reads the same key from its target. A name that spells one
    // address two ways would split one body's cache in two, so a row's name must be
    // its canonical address (#265). The binding is made before the socket opens,
    // because the body's first frame can arrive before connect() resolves.
    activateBody(bodyKeyFor(dial))
    metrics.claimDials++
    claimDial = { body, target: { ...dial } }
    log('claimDial', { body, server, host: dial.host, port: dial.port, name })
    // The body's own first dial. The session goes back to boot for it, so a claim
    // after a fault runs the same path as a claim on a lane that started cold.
    session.backendConnecting({ initial: true })
    // A dial is a new session, and the handover flag belonged to the leg that
    // ended. The reconnect path clears it in `onReconnect`; this path dials
    // without one, and a body ended on request is exactly the case where the new
    // session follows an end the core asked for.
    legHandover = false
    try {
      await backendLeg.connect()
    } catch (error) {
      metrics.claimDialsFailed++
      // The socket never opened, so this session is serving no body: the next claim
      // dials its own rather than waiting on one that was never there.
      claimDial = null
      // #1016: a dial the resolver refused is not a socket that failed. The word names it,
      // and the SRV record rides beside it. So a player's "that server did not answer"
      // leads the operator to a DNS record to fix, not to a connect with no cause.
      const unresolved = srvRefusalOf(error)
      // #1120: neither is a dial the custody writer lock refused. That is the lane's own
      // account, not the server the player picked, so it has its own word and its own
      // sentence — the outage's player was told a working server did not answer.
      const custody = custodyRefusalOf(error)
      const reason = unresolved !== null ? 'srv_unresolved' : (custody === null ? 'connect_failed' : 'custody_busy')
      log('claimDialFailed', {
        body,
        host: dial.host,
        port: dial.port,
        reason,
        ...(unresolved === null ? {} : { srvReason: unresolved.reason, srvRecord: unresolved.record }),
        ...(custody === null ? {} : { custody }),
        error: String(error?.message ?? error).slice(0, 200)
      })
      return { connected: false, reason, body }
    }
    return finishClaimLanding({ body, server, dial, bodyWarm: await awaitBodyWarm({ body }) })
  }

  // The wait's answer, turned into the front leg's answer. One place decides what a
  // warmed body means, so the first claim and a later wait on the same body cannot
  // disagree.
  function finishClaimLanding ({ body = null, server = null, dial = null, bodyWarm }) {
    if (!bodyWarm.attachReady) {
      metrics.claimDialsFailed++
      log('claimDialFailed', {
        body,
        host: dial?.host ?? null,
        port: dial?.port ?? null,
        reason: bodyWarm.reason,
        state: bodyWarm.state,
        marker: bodyWarm.marker,
        forced: bodyWarm.forced === true,
        configFrames: bodyWarm.configFrames,
        prefixFrames: bodyWarm.prefixFrames
      })
      return { connected: false, reason: bodyWarm.reason, body, warm: bodyWarm }
    }
    claimedBody = body
    metrics.claimBodies++
    log('claimBodyWarm', {
      body,
      server,
      host: dial?.host ?? null,
      port: dial?.port ?? null,
      state: bodyWarm.state,
      marker: bodyWarm.marker,
      // A landing on the batch marker and a landing on the grace look the same in
      // every other field.
      forced: bodyWarm.forced === true,
      configFrames: bodyWarm.configFrames,
      prefixFrames: bodyWarm.prefixFrames
    })
    return { connected: true, reason: null, body, target: dial, warm: bodyWarm }
  }

  // --- #261: a requested end ---

  // A player asked for this body to end, from the picker's Disconnect verb. The
  // claim is the front leg's record, so a claimed body is refused there, before
  // this is asked: the sentence that names the driver is written where the holder
  // is known. What is left is the session's half — whether this lane serves the
  // body the frame named, and what the end did.
  //
  // The body ends, arms no retry, and its cache goes with it, because a body that
  // is down has no state a client may be served. Every channel watching it ends
  // too: a body that ends takes its spectators with it (frontLeg.end).
  function disconnectBody ({ body = null, server = null, name = null } = {}) {
    if (cfg.picker !== true) {
      log('bodyDisconnectRefused', { body, server, name, reason: 'picker_off' })
      return { ended: false, reason: 'picker_off', body }
    }
    if (claimedBody === null) {
      // No claim has dialled a body on this lane, so it is not serving one: there
      // is nothing to end, and the row the client clicked names a server rather
      // than a body.
      log('bodyDisconnectRefused', { body, server, name, reason: 'no_body' })
      return { ended: false, reason: 'no_body', body }
    }
    if (body !== null && body !== claimedBody) {
      // One body per session, which is the same limit a claim reads.
      log('bodyDisconnectRefused', { body, server, name, reason: 'body_not_served', claimed: claimedBody })
      return { ended: false, reason: 'body_not_served', body: claimedBody }
    }
    const ended = endServedBody({ reason: 'requested', teardownReason: 'requested_disconnect', kickReason: 'body_disconnected' })
    if (ended.ended !== true) {
      log('bodyDisconnectRefused', {
        body: claimedBody,
        server,
        name,
        reason: ended.reason,
        state: session.state
      })
      return { ended: false, reason: ended.reason, body: claimedBody, state: session.state }
    }
    const body_ = claimedBody
    // The driver's seat is empty by the session's own refusal above, so this ends
    // the spectators: a body that ends takes every channel watching it.
    try {
      frontLeg.end('body_disconnected')
    } catch (error) {
      log('bodyDisconnectChannelsFailed', { error: String(error?.message ?? error).slice(0, 200) })
    }
    metrics.bodyDisconnects++
    log('bodyDisconnected', { body: body_, server, name, state: session.state })
    emit('body_disconnected', { body: body_, server, name })
    return { ended: true, reason: 'requested', body: body_, state: session.state }
  }

  // #261/#1063: the lane gives up the body it is on. Two callers reach it: the picker's
  // Disconnect verb, and a claim taking a body nobody holds. What they share is the end
  // itself, and the session owns the invariant it runs on: a body a client is standing in,
  // or one a move is in flight over, is refused here whatever the caller asked, because
  // ending it would take a world away from a client that still holds it. So the caller
  // passes the refusal on rather than predicting it.
  //
  // What is not shared is the verb's own: Disconnect ends the front's channels after this,
  // because a body that ends takes its watchers with it, and a claim must not, because the
  // claimant is parked on one of them.
  function endServedBody ({ reason, teardownReason = reason, kickReason }) {
    const ended = session.end({ reason })
    if (ended.ended !== true) return { ended: false, reason: ended.reason, state: session.state }
    const body = claimBodyId()
    teardownBackend({ reason: teardownReason, kickReason })
    // The core ended this leg on purpose. Its late end event belongs to the session
    // that is gone, and must not be read as the body faulting.
    legHandover = true
    // The body ended, so no landing is waiting on it: the late end event above is
    // swallowed, and it is the one path that would otherwise clear this.
    claimDial = null
    try {
      backendLeg.end(teardownReason)
    } catch (error) {
      log('bodyEndFailed', { body, reason: teardownReason, error: String(error?.message ?? error).slice(0, 200) })
    }
    return { ended: true, reason, body, state: session.state }
  }

  // --- #269/#259: a spectator, and the channel it watches through ---

  // #259: who may spectate. Any client this lane's identity gate admitted may
  // watch any body the lane serves and has up, whether a driver holds it or not.
  // The whitelist is the one authority the lane already has, and a spectator cannot
  // change the body: the front drops every frame it sends. A consent handshake with
  // the driver was declined, because it would put a dialog in front of a player who
  // is mid-game, and it would need a default for the driver who never answers.
  //
  // A body a driver holds and a body nobody drives are both watchable, and that
  // is the point: a claim is released when its connection ends, while the body
  // keeps its backend session, so the last player standing in a world is often
  // watching one with no driver. Two reasons are refused in words, because they
  // ask the player for different things: a body still connecting is worth waiting
  // for, and a body that is down is not.
  const WATCHABLE = new Set([STATES.WARM, STATES.ATTACHED, STATES.DETACHED])

  // The body this lane serves, while it can hand a client its state: its session
  // has an up connection and its cache holds the join. Null while it has none.
  function servedBody () {
    if (claimedBody === null) return null
    if (!session.warmReady) return null
    return WATCHABLE.has(session.state) ? claimedBody : null
  }

  // #597: what a caller can read about this lane, as one value, in GLOSSARY.md's
  // words.
  //
  // A snapshot is a value, not a feed and not a cache: every field is read from the
  // bag that owns it, at the call, so a snapshot taken after a claim reads the claim
  // and one taken after a move reads the body the move landed on.
  //
  // One row, because one session holds one backend connection. #1048 gives each
  // body its leg, and #629 gives this row its siblings.
  //
  // `state` is the session's own word, from `STATES` (src/core/session.js). The
  // move's answer is one field read from the move coordinator record (#628):
  // its phase, kind and pending restore travel together, so a reader never has
  // to combine them into a fifth answer.
  //
  // #627: the pre-auth window is the front leg's, and the snapshot reads it there.
  // The leg answers its policy's own `stats()`, in the policy's names, and the core
  // holds no copy. A leg that carries no such read answers null.
  function laneState () {
    const body = claimBodyId()
    return {
      bodies: [{
        body,
        // The address the body's leg holds open. A claim's dial sets it, and so
        // does a followed move, so it follows the body rather than the config. The
        // leg answers a copy, so this passes it on rather than narrowing it.
        server: backendLeg?.target ?? null,
        state: session.state,
        // #628: the coordinator's own view of the move in flight, or its idle view.
        move: move.view,
        // The claim's own record, or null: a body nobody holds, and a lane whose
        // leg carries no claim board.
        claim: typeof frontLeg?.claimOn === 'function' ? frontLeg.claimOn(body) : null,
        // The channels the core was told about. One session serves one body, so
        // every one of them watches this row's body.
        spectators: spectators.size,
        // The cache's word for "a complete join is held", not the session's
        // `warmReady`, which is a separate gate the session keeps.
        warm: cache.warm
      }],
      // #627: the window's own five numbers, or null. The leg is asked at each
      // snapshot, not read from the wiring report: that report is null until start()
      // and fixed afterwards, so a group taken from it would answer "no window" for a
      // lane whose leg has one. One window serves the lane, because one leg accepts
      // its sockets; #1048 gives each body its leg, and the group moves onto the row.
      preAuth: typeof frontLeg?.preAuthStats === 'function' ? frontLeg.preAuthStats() : null
    }
  }

  // Why the served body is not watchable yet. A session that failed its retries
  // is down; every other state that is not up is still coming.
  function bodyDownReason () {
    return session.state === STATES.FAILED || session.state === STATES.DOWN ? 'body_down' : 'body_not_warm'
  }

  // The question the front puts before it opens a spectator's channel: may this
  // client watch the body its row names? Nothing is dialled, because a spectator
  // watches a body that already has a session, and the answer is synchronous for
  // the same reason. The seam is that delivery is chosen by a channel and not by
  // one attach slot.
  function spectateBody ({ body = null, server = null, name = null } = {}) {
    metrics.spectateAsks++
    if (cfg.picker !== true) return { watching: false, reason: 'picker_off', body }
    if (claimedBody === null) {
      // No claim has dialled a body on this lane, so there is nothing standing to
      // watch. Watching never dials: that is the claim's act, and only its act.
      log('spectateRefused', { body, server, name, reason: 'no_body', state: session.state })
      return { watching: false, reason: 'no_body', body }
    }
    if (body !== null && body !== claimedBody) {
      // One body at a time is this session's limit, so a row naming another body
      // is not something there is to watch. A leg per body is #1048.
      log('spectateRefused', { body, server, name, reason: 'body_not_served', claimed: claimedBody })
      return { watching: false, reason: 'body_not_served', body: claimedBody }
    }
    if (servedBody() === null) {
      const reason = bodyDownReason()
      log('spectateRefused', { body: claimedBody, server, name, reason, state: session.state })
      return { watching: false, reason, body: claimedBody }
    }
    log('spectateAsked', { body: claimedBody, server, name, state: session.state, attached })
    return { watching: true, reason: null, body: claimedBody, server }
  }

  // The body's play state, written to one channel. This is the only path that
  // replays a body to a client that is not its driver: the session, the pose and
  // the driver's own channel are untouched, because watching is not driving. A
  // spectator's frames are the same replay an attach would build, so what it sees
  // is the body as it stands rather than a second login. It needs a body, not a
  // driver, which is why the guard is the body's and not the attach's (#259).
  //
  // #618: `skin` is the textures property off the profile the front verified for this
  // client, and it is the spectator's own, never the body's. The front reads it off the
  // sessionserver's answer and this function writes one entry naming the spectator with
  // it, on the spectator's channel alone.
  function spectateView ({ name = null, uuid = null, channel = null, skin = null } = {}) {
    if (typeof channel !== 'string' || channel.length === 0) {
      return { watching: false, reason: 'no_channel' }
    }
    if (servedBody() === null) {
      const reason = claimedBody === null ? 'no_body' : bodyDownReason()
      log('spectateViewRefused', { name, channel, reason, state: session.state })
      return { watching: false, reason }
    }
    const synthesized = synthAttach({
      // #1030: a spectator's world holds its players only if every body it lands on has an
      // entry in front of it, and the entry is the holder's, not the cache's (#1027).
      snapshot: pendingPlayerInfo.forReplay(cache.snapshot()),
      pose: session.currentPose,
      teleportId: frontTeleportSeq,
      includeConfig: false
    })
    frontTeleportSeq = synthesized.teleportId
    // #737, #1125, #1244: the counts the attach record carries (#717, #739), read on this
    // path too, so a reader comparing the two records does not have to know which meaning
    // each name holds. Each count is one selected-channel outcome. `replayed` is the
    // cached frames written, the synthesized position excluded. `frames` is every written
    // outcome, the position included. `queued`, `withheld` and `refused` are the
    // non-written outcomes, with the position included in `refused`. The count the replay
    // built is neither of these and this record no longer publishes it. What a client is
    // missing is the outcome, and a frame nobody received is not a fact about this socket.
    const { frames, replayed, queued, withheld, refused } = replayOutcomesFor(synthesized.frames, {
      name,
      channel,
      reason: 'spectate'
    })
    // #614: the channel is a channel of the body from here, which is what the held
    // packs are offered on and what the relay counts while it watches. Recorded before
    // the entry below, so this pass reaches the body it names.
    // #636: the pose starts where the proxy put that client. The replay's synthesized
    // position is the body's own pose, so a spectator that has not moved is standing in
    // the body, and a spectator nobody can place would be drawn nowhere at all.
    // #685: and the skin is recorded with it, once, because the record is the one home of
    // it: the entry on this channel below and the announcement of this player on every
    // other channel both read it, and neither holds a copy that could drift.
    //
    // A property `playerInfoEntry` would refuse is no skin, and it is dropped at this one
    // write rather than in each reader: the record then holds a property the builder takes
    // or none, and one test serves both frames. The front's own `skinSupplied` record and
    // this landing's `ownSkin` are the two lines that show a client got no entry from it.
    const recordedSkin = typeof skin?.value === 'string' && skin.value !== '' ? skin : null
    spectators.set(channel, { name, uuid, pose: session.currentPose, skin: recordedSkin })
    // #614: the body's entry, naming the puppet, on every channel of the body. Written
    // before the mode frames below, which are the last word on this socket (#259).
    //
    // #618, and the ticket's own wording: "the body's entry for a spectator carries the
    // spectator's own property" reads as the entry that names that spectator, which is the
    // frame below. The entry that names the puppet keeps the puppet's property, because
    // moving the puppet's skin onto a spectator's own body is #516's bug with the skins
    // swapped, and the body's entry is what tells a late channel who the body is.
    sendPuppetSkin({ reason: 'spectate' })
    // #618: and the entry that names this spectator's own player, with the skin its
    // account sent. Written after the body's entry, so a client that reads both has the
    // puppet for the body and its own account for the body it controls. #685: it reads the
    // skin back off the record written above, so this frame and the announcement below are
    // two writes of one fact.
    const ownSkin = sendSpectatorSkin({ channel })
    // #635: and the entity the entry is for. The order is the module's: the entry above
    // names the puppet, and a spawn is what gives a client a body for it. Written after
    // the replay and outside it, so the parity rung's expectation still sees a join
    // stream this proxy added no body to.
    virtualPlayers.forget({ channel })
    const virtualFrames = writeVirtualPlayers({ reason: 'spectate' })
    // #614: and the packs the body holds. A spectator lands in play, so a pack the
    // backend sent during its own configuration was withheld from it. The held copy is
    // the one a client that lands later reads.
    const packsOffered = offerHeldPacks({ channel })

    // #259: the client has to be told it is watching, or it fights the world it
    // was put in. The replay carried the body's own game mode and abilities from
    // the cache, both of them `latest` frames, so these go after it. On this socket
    // they are the last word, and they reach no other channel.
    const modeFrames = writeSpectatorMode({ channel })
    metrics.spectatorViews++
    log('spectateView', {
      name,
      channel,
      frames,
      replayed,
      queued,
      withheld,
      refused,
      // #635: what this client was told about the puppet's body, beside the frames it was
      // told about the world. A zero here beside a zero in the counters is the report the
      // owner filed.
      virtualFrames,
      modeFrames,
      packsOffered,
      // #618: whether this spectator's own player was named by an entry carrying its
      // account's skin. False is a client left on a vanilla default, and the front's
      // `attachAllowed` record says why: the answer carried no textures property.
      ownSkin,
      body: claimedBody,
      state: session.state,
      attached
    })
    emit('spectate_view', { name, channel, frames, replayed, queued, withheld, refused, modeFrames, virtualFrames, packsOffered, ownSkin })
    return { watching: true, reason: null, frames, replayed, queued, withheld, refused, modeFrames, virtualFrames, packsOffered, ownSkin }
  }

  // #259: a spectator's channel closed. Its client is gone, so the relay stops when
  // it was the last one and no driver is attached. Nothing else changes: the body
  // was never the spectator's.
  function spectatorLeft ({ channel = null, name = null } = {}) {
    if (typeof channel === 'string') spectators.delete(channel)
    // #636: every channel still open was told about that player, so each is owed the one
    // destroy that ends it. Written even when that was the last spectator: the driver may
    // still hold the body, and it is the client that has to stop drawing the one who left.
    if (canDeliverPlay()) writeVirtualPlayers({ reason: 'spectate_left' })
    log('spectateLeft', { channel, name, spectators: spectators.size, state: session.state })
    emit('spectate_left', { channel, name, spectators: spectators.size })
    return { watching: spectators.size }
  }

  // #259: the two frames that say what the spectator is in the body as. Minecraft
  // keeps the game mode in two places: `login`'s spawn info, which the replay
  // carries verbatim from the body, and this later change. Abilities are a
  // separate frame the client keeps its own copy of. A spectator in survival's
  // abilities can fall, take damage, and open a crafting grid on a body it may
  // not touch. The frames are src/core/spectator-mode.js's (#633), and they are
  // written on this one channel: a driver is a player in the world.
  function writeSpectatorMode ({ channel }) {
    let written = 0
    try {
      for (const frame of spectatorModeFrames()) {
        if (writtenOutcome(writeFrontPacket(frame.name, frame.packet, { channel }))) written++
      }
    } catch (error) {
      log('spectateModeRefused', { channel, error: String(error?.message ?? error).slice(0, 200) })
    }
    return written
  }

  function attachPlayer ({ name, uuid, includeConfig = true } = {}) {
    // #16: the front reports play-ready for a client that attached during the
    // puppet's configuration. It is already attached, so it must not go
    // through the warm attach gate again.
    if (earlyAttach !== null) {
      earlyAttach = null
      if (session.warmReady) {
        frontPlayReady = true
        return replaySnapshot({ name, includeConfig, reason: 'early_attach' })
      }
      // The backend has not finished its own warm yet: hold the replay until
      // the join prefix is complete, so the client gets one coherent world.
      // Live play frames stay withheld until then, or the replay would arrive
      // after state the client already has.
      frontPlayReady = false
      pendingEarlyReplay = { name, includeConfig }
      log('earlyAttachWaitingWarm', { name, backendLogins: session.backendLogins })
      return { attached: true, pending: true, replayed: 0 }
    }
    const attempt = session.attachAttempt({ uuid, name })
    if (!attempt.accepted) {
      log('attachFailed', { reason: attempt.reason, uuid, name })
      emit('attach_failed', attempt)
      return { attached: false, reason: attempt.reason }
    }
    attached = true
    attachedName = name ?? null
    attachedUuid = uuid ?? null
    frontPlayReady = true
    transferNoticeSent = false
    metrics.attaches++
    telemetry.metric('monoplayer.attaches', 1, { player: name })
    return replaySnapshot({ name, includeConfig, reason: 'attach' })
  }

  function detachPlayer ({ reason = 'client_disconnect', answerGate = true } = {}) {
    if (!isAttached()) return { detached: false, state: session.state }
    // #22: the client left mid-move. There is nobody left to restore, so the
    // move becomes the ordinary puppet-only transfer and the held snapshot is
    // released. Both the move and the session finish their transition before
    // any observer sees the abandonment log (#628).
    const abandoningMove = move.kind !== null || move.restorePending
    detachedHandoff()
    // #73: nobody is attached now, which is the gate fallback's own condition,
    // so a configuration gate this client left unanswered is the puppet's. A
    // play dialog stays held: it is the human's (#20).
    answerHeldGateOnDetach({ reason, answerGate })
    // #98: a pack nobody answered is the same condition. A required pack the
    // server hears nothing about can end the session, so the puppet answers it
    // and the held copy stays for the next client.
    if (answerGate === true) answerPendingPacksOnDetach({ reason })
    const result = session.detach({ reason })
    if (abandoningMove) {
      move.discard()
      reconfigurationWaitingWorld = false
      clearReconfigurationTimer()
      log('reconfigurationAbandoned', { reason })
    }
    log('detach', { reason, pose: result.pose })
    emit('detach', { reason, pose: result.pose })
    return result
  }

  // #73: a detach is a state change, not a clock. It makes "no client
  // attached" true, and that is the condition the gate fallback names (#21), so
  // the leg answers the gate as the puppet. The leg writes through the same
  // wrapper a headless session uses, so a client that attached in the meantime
  // keeps the gate as theirs.
  //
  // A play dialog is never the fallback's (#20), and a gate the puppet has left
  // configuration for cannot be answered: the packet id is state-scoped, so it
  // stays held for a client that can answer it.
  //
  // A detach a timer caused is still a detach, not a clock: the restore deadline
  // reaching detachPlayer answers the gate for the same reason, because that
  // client is not coming back on its connection.
  function answerHeldGateOnDetach ({ reason = 'client_disconnect', answerGate = true } = {}) {
    const held = pendingDialog.peek()
    if (held === null || held.state !== 'configuration') return
    if (answerGate !== true) return
    if (!backendConfiguring || !backendSessionOpen) {
      log('controlDialogWithheld', {
        name: held.name,
        reason: 'puppet_state',
        detach: reason,
        backendConfiguring,
        backendSessionOpen
      })
      return
    }
    const frame = pendingDialog.forAttach(held.state)
    let outcome = { answered: false, reason: 'leg_cannot_answer' }
    // #605: whether the leg carries this is a row of BACKEND_LEG_CALL_INS, whose
    // report names it on the start record when it does not. A `typeof` guard here
    // would be a second home for the same fact, and a leg without the method would
    // go on saying nothing.
    if (backendCarries('answerHeldGate')) {
      try {
        outcome = backendLeg.answerHeldGate({ state: held.state, name: held.name, data: frame?.data ?? null })
      } catch (error) {
        // This runs inside the front leg's socket event: a throw here would
        // escape into it, so a failing leg leaves the gate held instead.
        log('controlDialogWithheld', {
          name: held.name,
          reason: 'leg_error',
          detach: reason,
          error: String(error?.message ?? error).slice(0, 200)
        })
        return
      }
    }
    if (outcome?.answered !== true) {
      // Not answered is a real outcome: a client can attach between the detach
      // and the write, and then the gate is that client's. It stays held.
      log('controlDialogWithheld', { name: held.name, reason: outcome?.reason ?? 'not_answered', detach: reason })
      return
    }
    pendingDialog.clear()
    // The write reported the answer through the puppet-answered marker, and
    // that marker belongs to the gate just dropped: no show follows it to spend
    // it, and a later one is the next client's question.
    puppetAnsweredDialog = null
    metrics.controlDialogsAnsweredOnDetach++
    log('controlDialogAnsweredOnDetach', { name: held.name, state: held.state, detach: reason })
  }

  function detachedHandoff () {
    attached = false
    attachedName = null
    attachedUuid = null
    forgetPuppetSkin()
    frontPlayReady = false
    earlyAttach = null
    pendingEarlyReplay = null
  }

  // --- wiring ---

  // #605: whether the backend leg carries a call-in the core makes on it. The
  // table owns the list, the report says what the leg did not carry, and the start record
  // names a hole, so the core reads the report instead of testing the leg's shape a
  // second time.
  //
  // #818: the report holds one list, so a call row the leg answered is a name `missing`
  // does not carry. The row is looked up in the table first: `missing` alone would answer
  // "carried" for a name that is no call row at all.
  function backendCarries (name) {
    const row = BACKEND_LEG_CALL_INS.find(entry => entry.name === name)
    return row?.kind === 'call' && legWiring !== null && !legWiring.backend.missing.includes(name)
  }

  function start () {
    if (started) return

    // #592, #605: the core applies FRONT_LEG_CALL_INS and BACKEND_LEG_CALL_INS here, and
    // in no other place. What a row is, and what a lane does when it needs a different
    // registration, are src/service/wire-leg-to-core.js's. The report carries names and
    // no handler (#718). The attach cut a lane used to wrap is the core's own `attach`
    // event (#683).
    legWiring = {
      backend: wireLegToCore({ core: handle, leg: backendLeg, table: BACKEND_LEG_CALL_INS }),
      front: wireLegToCore({ core: handle, leg: frontLeg, table: FRONT_LEG_CALL_INS })
    }

    // #887: the flag says both legs above are wired, so it is set after the wiring. A
    // registration a leg refuses (#824) throws out of the assignment above, and leaves no
    // report and no start record, so a second start() asks again instead of returning at
    // the guard on a core with none of its call-ins. It cannot converge: the front leg's
    // refusal is the lane's handler, and the backend leg above keeps what this attempt
    // registered on it.
    started = true

    // #592: a leg that lacks a call-in is silent otherwise: it answers the attach
    // from its own fallback, in words the lane never reads. The names it did not
    // carry ride the start record, one list per interface.
    log('start', {
      whitelist: identity.whoAmI().whitelist,
      puppet: cfg.puppet,
      started: true,
      legMissing: { front: legWiring.front.missing, backend: legWiring.backend.missing }
    })
    emit('start')
  }

  // #605: the call-ins the tables name land on these, so the registration is a
  // table row and the core keeps the behaviour it always had. Each was a closure
  // inside start() until the tables took the registration.

  function backendEnd ({ reason = 'backend_end' } = {}) {
    // #258: a body that ended is not a body this session is waiting on. The
    // claim bookkeeping that survives is `claimedBody`, which is what refuses a
    // second body (#260).
    claimDial = null
    // #22: the leg the core ended for a handover reports its end late.
    if (legHandover) {
      legHandover = false
      log('backendEndHandedOver', { reason })
      return
    }
    // #22: the moved-to session faulted while the client follows it, at any
    // stage of the move: before its configuration, during it, or after its
    // play login. The client is restored from the pre-transfer snapshot on
    // the connection it kept; it is never kicked for a move it can survive.
    if (move.kind !== null) {
      const kind = move.kind
      // #87: a dial that never opened a session is not the target dying. The
      // target closed the socket before its first frame — the race a transfer
      // intent from the same account makes — so the move waits for the next
      // dial and the follow budget owns the give-up. Failing here restores a
      // client the target may still accept.
      if (!backendSessionOpen) {
        log('backendDialClosed', { reason, kind, state: session.state })
        teardownBackend({ reason, retainFront: true })
        return
      }
      log('backendEndDuringMove', { reason, kind, state: session.state })
      failTransfer({ reason: `target_lost:${reason}` })
      return
    }
    const reconfigured = reconfigureRequested
    reconfigureRequested = false
    // A transfer already tore the session down synchronously; the late
    // socket end is recorded, not replayed.
    if (session.state === STATES.RECONNECTING) {
      const outcome = session.backendDown({ reason })
      log('backendEndLate', { reason, outcome })
      return
    }
    // A normal fault resets the redirect chain; a followed transfer keeps it.
    if (pendingTransfer === null) clearTransferChain('backend_end')
    teardownBackend({
      reason,
      kickReason: reconfigured ? RECONFIGURE_REASON : 'backend_disconnected'
    })
  }

  function backendError ({ error } = {}) {
    log('backendError', { error: String(error?.message ?? error) })
  }

  function backendFrame (frame) {
    const { state, name, buffer, data = {} } = frame
    // #22: a frame from the leg the core ended for a handover belongs to the
    // dead session. It must not enter the target's cache, and it must not
    // clear the handover flag: the old socket's end would then read as the
    // target faulting.
    if (legHandover) {
      metrics.lateFramesAfterHandover++
      return
    }
    // #260: the first frame of a session binds its body's cache, which is where a
    // dial the orchestrator made on its own is learned.
    if (!backendSessionOpen) syncDialledBody()
    backendSessionOpen = true
    // Exact packet journal + one frame counter per backend frame. Lifecycle
    // log records come only from the log() funnel, never one per frame.
    // #416: the body this frame crossed. Never a channel: one body's stream reaches
    // every channel on it (src/core/channels.js).
    journal.frame({ dir: 's2c', state, name, buffer, body: activeBody })
    const metricPolicy = state === 'play' || state === 'configuration'
      ? clientboundPolicy(state, name)
      : null
    telemetry.metric('monoplayer.frames', 1, {
      direction: 's2c',
      state,
      name,
      // A state the policy has no table for is `ignored`: nothing routed the frame.
      result: metricPolicy ? S2C_FRAME_RESULT[metricPolicy.decision] : 'ignored'
    })
    if (state === 'configuration') {
      metrics.configFrames++
      backendSessionOpen = true
      // #22: a leg that refused the round on the intent gets another try once
      // the target has a configuration to serve.
      startClientReconfiguration()
      announceBrand()
      const policy = clientboundPolicy('configuration', name)
      if (name === 'ping') {
        // Per-leg latency ping: answer on the puppet leg, never replay.
        backendLeg.write('pong', { id: data.id })
        return
      }
      if (name === 'transfer') {
        // A configuration-phase transfer happens before the play login, when
        // the session has no warm state to move. v1 blocks it (counted) and
        // leaves the session where it is; the play-state follow path is the
        // product behavior.
        metrics.transfersBlocked++
        log('transferBlocked', {
          state: 'configuration',
          host: typeof data.host === 'string' ? data.host : null,
          port: Number.isInteger(data.port) ? data.port : null
        })
        return
      }
      // #16: the backend is in its configuration phase, whatever this frame
      // turns out to be. Record it first, so a client may attach now and
      // follow this stream live — a gate can be the first frame of the phase.
      if (!backendConfiguring) {
        backendConfiguring = true
        log('backendConfiguring', { state: session.state })
      }
      // #98: a configuration-phase pack is the human's to answer, like a gate,
      // and the held copy is what a client arriving later receives.
      if (name === 'add_resource_pack' || name === 'remove_resource_pack') {
        handleResourcePack({ state: 'configuration', name, buffer, data })
        return
      }
      if (policy.decision === DECISION.CONTROL) {
        // #16: a configuration gate is the human's to answer. The holder keeps
        // it while no client follows this stream.
        handleControlDialog({ state: 'configuration', name, buffer, data })
        return
      }
      if (policy.decision === DECISION.BLOCK) {
        blockClientbound('configuration', name, policy, data)
        return
      }
      if (!policy.cache) return
      const pushed = cache.push('configuration', name, buffer, data)
      const clientInConfiguration = session.state === STATES.CONFIGURING || move.clientReconfiguring
      if (pushed.cached && policy.relay && clientInConfiguration) {
        const reconfiguring = move.clientReconfiguring
        writeFrontRawCounted(buffer, { state: 'configuration', name }, {}, () => {
          metrics.configFramesRelayed++
          if (reconfiguring) metrics.configFramesReconfigured++
        })
      }
      // #87: the round now covers the dial as well, so a target that is
      // configuring is not a target that stalled. Each frame the target sends
      // re-arms the deadline; one that stops sending still ends the round.
      if (move.clientReconfiguring) armReconfigurationTimer()
      return
    }
    if (state !== 'play') {
      // Handshake/login frames (encryption_begin, compress, login success)
      // belong to the puppeted backend connection only. Replaying them in
      // the front's play state makes the client read packet id 0x01 as
      // add_entity and reject the joining client.
      metrics.nonPlayFramesIgnored++
      return
    }
    backendPlayFrame({ name, buffer, data })
  }

  function frontServerbound (serverbound) {
    const name = serverbound.name
    const state = serverbound.state ?? 'play'
    const attachedNow = isAttached()
    // Classify before recording so the frame counter carries the outcome.
    const decision = attachedNow
      ? classifyServerbound(name, serverbound.data, { mode: cfg.chat, state })
      : { action: 'drop', chat: false }
    journal.frame({ dir: 'c2s', state, name, buffer: serverbound.buffer, body: activeBody })
    telemetry.metric('monoplayer.frames', 1, {
      direction: 'c2s',
      state,
      name,
      result: decision.action === 'forward' ? 'forwarded' : 'dropped'
    })
    if (!attachedNow) {
      metrics.serverboundNotAttached++
      log('serverboundIgnored', { name: serverbound.name, reason: 'not_attached' })
      return
    }
    // #22: a retained client outlives the backend leg for the length of a
    // move. The frame belongs to the connection being handed over and cannot
    // be written into the new one, so it is dropped and counted.
    if (!backendSessionOpen) {
      metrics.serverboundDropped++
      bumpName(metrics.serverboundDroppedByName, name)
      log('serverboundDropped', { name, state, reason: 'backend_moving' })
      return
    }
    if (decision.action === 'rewrite') {
      // #18: the human's client information reaches the backend only in the
      // form the proxy owns. noteClientSettings records it and writes the
      // merged packet, so the client's own view distance never crosses.
      const outcome = noteClientSettings(serverbound.data ?? {})
      if (outcome.sent) {
        metrics.clientSettingsRewritten++
        metrics.serverboundForwarded++
        bumpName(metrics.serverboundByName, serverbound.name)
      } else {
        // No usable fields, no learned cap, or a failed write: the frame did
        // not reach the backend, so the ledger says dropped, not forwarded.
        metrics.serverboundDropped++
        bumpName(metrics.serverboundDroppedByName, serverbound.name)
      }
      log('serverboundRewrite', {
        name: serverbound.name,
        noted: outcome.noted === true,
        sent: outcome.sent === true,
        reason: outcome.reason ?? null
      })
      return
    }
    if (decision.action === 'speak') {
      // #19: the human's text is spoken by the puppet leg, never forwarded.
      // The frame carried the human's signature and offset, which the backend
      // cannot use; the leg signs the text again as the puppet.
      const spoken = chatText(name, serverbound.data)
      // #605: `chat` is a row of BACKEND_LEG_CALL_INS, so the report says whether
      // this leg carries it rather than a guard here guessing at its shape.
      if (!spoken || !backendCarries('chat')) {
        dropChat(name, spoken ? 'leg_has_no_chat' : 'no_text')
        return
      }
      try {
        backendLeg.chat(spoken.text)
        metrics.chatSent++
        log('chatSent', { name, command: spoken.command, chars: spoken.text.length })
        emit('chat_sent', { name, command: spoken.command })
      } catch (error) {
        dropChat(name, 'send_failed', { error: String(error?.message ?? error).slice(0, 200) })
      }
      return
    }
    if (decision.action === 'drop') {
      if (decision.chat) {
        dropChat(name, decision.reason)
        return
      }
      metrics.serverboundDropped++
      bumpName(metrics.serverboundDroppedByName, serverbound.name)
      return
    }
    // #16: the packet id is state-scoped, so the frame must be written into
    // the state it was sent in. A configuration answer that arrives after the
    // play login, or a play frame while the puppet is still configuring, is
    // the wrong packet id and would end the backend session.
    if ((state === 'configuration') !== backendConfiguring) {
      metrics.serverboundDropped++
      bumpName(metrics.serverboundDroppedByName, name)
      log('serverboundDropped', { name, state, reason: 'puppet_state_mismatch' })
      // #98: a client that replayed a configuration-phase pack after the
      // puppet left configuration can still load it; its answer has no packet
      // id to travel under, and the puppet already said accepted and loaded.
      if (name === 'resource_pack_receive') {
        log('resourcePackAnswerUnforwardable', { state, uuid: serverbound.data?.uuid ?? null })
      }
      return
    }
    if (state === 'play') {
      session.setPose(
        capturePose(session.currentPose, serverbound.name, serverbound.data)
      )
      // #635: where the puppet's own client says it is, the spectator's copy of it
      // follows. A channel that is not watching costs one comparison.
      if (spectators.size > 0) writeVirtualPlayers({ reason: 'movement' })
    }
    // #16: the frame carries its own state. A configuration answer reaches a
    // puppet that is still in configuration, where a play-state write would
    // be a different packet id.
    backendLeg.writeRaw(serverbound.buffer, { state, name: serverbound.name })
    // The human answered a control dialog: the held copy is no longer
    // pending, so a later attach is not shown a question already answered.
    const answered = pendingDialog.answer({ state, name: serverbound.name })
    if (answered.answered) {
      metrics.controlDialogsAnswered++
      log('controlDialogAnswered', { name: serverbound.name, state: answered.state, dialog: answered.name })
    }
    // #98: the human's own pack status reached the backend. The held copy is
    // not released: the pack stays installed for the next client.
    if (name === 'resource_pack_receive') {
      const packUuid = serverbound.data?.uuid ?? null
      const result = serverbound.data?.result ?? null
      const noted = pendingPacks.answered({ uuid: packUuid, result })
      metrics.resourcePacksAnswered++
      log('resourcePackAnswered', {
        state,
        uuid: packUuid,
        result,
        terminal: noted.terminal === true,
        // #1123: a count, not `pendingPacks.held`'s boolean. Every record here that says `held` now
        // says how many, so one word means one thing across the pack records.
        held: pendingPacks.size
      })
      emit('resource_pack_answer', { state, uuid: packUuid, result })
    }
    metrics.serverboundForwarded++
    bumpName(metrics.serverboundByName, serverbound.name)
    if (ACTION_SERVERBOUND.has(serverbound.name)) {
      log('serverboundAction', { name: serverbound.name, attached: true })
    }
  }

  // Backend play frame routing (per-leg keep-alive/pong answering, pose
  // teleports, cache, live forwarding).
  // #16: the front reports that the attached client entered its own
  // configuration phase. This is the first moment a configuration frame reaches
  // it in a state it parses, so a held configuration gate goes out here.
  function configuringReady ({ name = null } = {}) {
    // #98: the client is in its own configuration phase now, which is the one
    // moment a configuration-phase pack can reach it. The attach call-in runs
    // later, at play login, so a warm attach has nothing else to hang this on.
    const packs = resendPendingPacks('configuration')
    if (!attached || session.state !== STATES.CONFIGURING) {
      log('configuringReadyIgnored', { reason: 'not_configuring', state: session.state, packs: packs.sent })
      return { attached: false, sent: false, packs: packs.sent }
    }
    const outcome = resendPendingDialog('configuration')
    log('configuringReady', { name, sent: outcome.sent === true, packs: packs.sent })
    return { attached: true, sent: outcome.sent === true, packs: packs.sent }
  }

  // #1245: the front leg reports every connection phase change here, so the
  // deployed body receives the one record that owns the phase instead of
  // reading copied flags.
  function frontConnectionPhase (change = {}) {
    const report = {
      from: change.from ?? null,
      to: change.to ?? null,
      event: change.event ?? null,
      generation: change.generation ?? null,
      username: change.username ?? null,
      uuid: change.uuid ?? null
    }
    // The `event` key is the phase transition's own name; the log record's
    // event key is this method's name, so the log carries the transition as
    // `transition` and the emitted report keeps the callback's shape.
    log('frontConnectionPhase', {
      from: report.from,
      to: report.to,
      transition: report.event,
      generation: report.generation,
      username: report.username,
      uuid: report.uuid
    })
    emit('connection_phase', report)
    return { received: true, phase: report.to }
  }

  // The replay a pre-warm client still owes: sent once, when the join prefix
  // is warm, whether the warm came from the marker or the readiness fallback.
  function replayPendingEarly () {
    if (pendingEarlyReplay === null || !cache.warm) return null
    const pending = pendingEarlyReplay
    pendingEarlyReplay = null
    frontPlayReady = true
    return replaySnapshot({ name: pending.name, includeConfig: pending.includeConfig, reason: 'early_attach' })
  }

  function backendPlayFrame ({ name, buffer, data }) {
    metrics.backendFrames++
    backendSessionOpen = true
    // #87: the round's deadline covers the wait for the target's state, and a
    // frame that arrives proves the target is alive: re-arm it, as the
    // configuration branch does. A target that stops sending still ends the
    // round.
    if (move.kind !== null) armReconfigurationTimer()

    // #16: an early-attach client gets its replay as soon as the join prefix is
    // warm. The live path warms on the readiness fallback as well as on the
    // marker, so this is checked per frame as well as at the marker below.
    replayPendingEarly()

    // #98: the resource pack is a control frame the human answers, so it never
    // reaches the cache: the pending holder keeps the one copy.
    if (name === 'add_resource_pack' || name === 'remove_resource_pack') {
      handleResourcePack({ state: 'play', name, buffer, data })
      return
    }

    if (name === 'bundle_delimiter') {
      // Bundle delimiters are a transport grouping, not state. Replaying them
      // alongside individually cached packets makes the client parse the
      // bundle's concatenated payload as one oversized packet. Drop the
      // delimiter and relay the enclosed packets individually.
      metrics.bundleDelimitersDropped++
      return
    }

    if (name === 'player_info') {
      // #1030: the add this frame carries is the entry a client needs before it will place
      // that player's body, and a replay cannot get one from the cache (#1027 marks the frame
      // live-only). Held here, replayed in front of the spawn it belongs to
      // (src/core/pending-player-info.js). An update is live-only and the holder keeps
      // nothing of it.
      pendingPlayerInfo.record({ state: 'play', name, buffer, data })
      // #99: the puppet's skin, as the server itself states it. A backend lists
      // the puppet with its own textures property, and that property is the only
      // skin the proxy will ever send. A later frame may carry a different skin
      // (a server-side skin change); the client keeps the entry it holds, so the
      // frame is recorded and the replay already served is left alone.
      //
      // #134: the property is the one the puppet's own entry carries, and no
      // other. See testdata/skin-verdict.md for what picking by position did on
      // the live lane.
      //
      // #614: the entry that names the puppet, and the name beside it, come out of the
      // same read. A skin frame names one player, so a name taken from another entry
      // would write one player's body under another player's name.
      const puppetUuid = cfg.puppet.uuid ?? null
      const entry = skinEntryOf(data, { uuid: puppetUuid })
      // #134: no UUID is no skin, and guessing by position is how a stranger's
      // skin reached the human's body. A config that names no puppet UUID takes
      // none, and says so once, on the first frame that did carry a skin.
      if (entry === null && puppetUuid === null && cfg.skin.showPuppetSkin && !puppetSkinUnidentifiedLogged && carriesTextures(data)) {
        puppetSkinUnidentifiedLogged = true
        log('puppetSkinUnidentified', { reason: 'no_puppet_uuid' })
      }
      if (entry !== null) {
        const changed = puppetSkin === null || puppetSkin.property.value !== entry.property.value
        // #134: both values, once, when they differ. The ticket could not tell
        // whether a backend re-signs its property per login or whether the
        // comparison was comparing the wrong things. The next reader can.
        const was = puppetSkin === null ? null : puppetSkin.property.value
        puppetSkin = entry
        if (changed) {
          log('puppetSkinKnown', {
            uuid: puppetUuid,
            signed: typeof entry.property.signature === 'string',
            was,
            value: entry.property.value
          })
        }
        // A backend that lists the puppet after its play login is the ordinary
        // case on Paper, so the property often arrives after the attach replay
        // and this call is what reaches the client that is already in play. It
        // reaches every channel of the body (#614), because a spectator is usually
        // watching by then and no later frame repairs the entry it was never given.
        if (changed) sendPuppetSkin({ reason: 'property_arrived' })
      }
    }

    if (name === 'login') {
      // Cache the login first: a move that completes on this frame builds its
      // replay from the cache, and the replay must carry the login.
      const pushed = cache.push('play', name, buffer, data)
      if (pushed.cached) metrics.framesCached++
      // The real backend login event backendLogins counts. Attach/detach never
      // touches this, and a doubled replayed login frame during an already-warm
      // session is not a login: one real login per backend connection.
      if (awaitingBackendLogin) {
        awaitingBackendLogin = false
        const login = session.backendLogin({ entityId: data.entityId })
        backendConfiguring = false
        scheduleTransferChainReset()
        applyBackendViewDistance(data)
        log('backendLogin', {
          entityId: data.entityId,
          backendLogins: session.backendLogins,
          fromConfiguring: login.wasConfiguring === true,
          fromTransfer: login.fromTransfer === true,
          restored: login.restored === true
        })
        emit('backend_login', { entityId: data.entityId })
        // #22: the moved-to session's play login. The client's replay waits for
        // the client itself to be back in play on its own connection.
        if (login.fromTransfer === true || login.restored === true) {
          move.markTargetLogin()
          maybeCompleteReconfiguration()
        }
      }
      // Cache-only: a login frame is replayed to an attach, never relayed
      // into an already-playing client's connection.
      return
    }

    if (name === 'keep_alive') {
      // Backend leg answers its own keep-alives; never relayed to the front.
      backendLeg.write('keep_alive', { keepAliveId: data.keepAliveId })
      return
    }
    if (name === 'ping') {
      backendLeg.write('pong', { id: data.id })
      return
    }
    if (name === WARM_MARKER) {
      // P1#2: every backend chunk batch finish is answered with
      // chunk_batch_received on the backend leg — warm or not. The first
      // (unwarm) batch also completes the warm pin; after warm the marker is
      // ordinary cacheable/relayed state.
      const wasWarm = cache.warm
      const pushed = cache.push('play', name, buffer, data)
      if (pushed.cached) metrics.framesCached++
      backendLeg.write('chunk_batch_received', { chunksPerTick: 32 })
      if (!wasWarm) {
        session.warmComplete({ marker: name })
        replayPendingEarly()
      } else if (canDeliverPlay()) {
        writeFrontRaw(buffer, { state: 'play', name })
      }
      return
    }

    if (name === 'position') {
      // Position is per-leg owned: confirm on the backend leg, follow the
      // backend teleport in the session pose, and (only when somebody is in play
      // on the body) synthesize a fresh position with a proxy-owned teleportId.
      // Never cached, never replayed. #259: a spectator is somebody in play.
      session.setPose(capturePose(session.currentPose, 'position', data, { backend: true }))
      backendLeg.write('teleport_confirm', { teleportId: data.teleportId })
      if (canDeliverPlay()) {
        frontTeleportSeq++
        writeFrontPacket('position', {
          teleportId: frontTeleportSeq,
          x: data.x,
          y: data.y,
          z: data.z,
          yaw: data.yaw,
          pitch: data.pitch,
          dx: 0,
          dy: 0,
          dz: 0,
          flags: 0
        }, { synth: true })
        metrics.positionsSynthesized++
        // #635: after the body's own position frame, so a spectator's world moves in the
        // order it was told about.
        if (spectators.size > 0) writeVirtualPlayers({ reason: 'teleport' })
      }
      if (cache.push('play', name, buffer, data).cached) metrics.framesCached++
      return
    }
    if (name === 'transfer') {
      handleTransfer(data)
      return
    }

    if (name === 'start_configuration') {
      // #22: a reconfiguration cannot start under a move that is already
      // holding the client and the cache, or under a restore round that still
      // owes the client the pre-transfer snapshot (#1116). It is recorded and
      // left alone.
      if (move.kind !== null || move.restorePending) {
        metrics.clientboundBlocked++
        bumpName(metrics.clientboundBlockedByName, name)
        log('backendReconfigureIgnored', {
          reason: move.kind !== null ? 'move_in_flight' : 'restore_pending',
          kind: move.kind
        })
        return
      }
      blockClientbound('play', name, clientboundPolicy('play', name), data)
      // With the key on, the front serves the restarted phase on the client's
      // own connection. With the key off the puppet leg is ended on purpose,
      // and the normal backend-down path kicks the client with a clear reason.
      if (!cfg.transfer.keepConnection) {
        log('backendReconfigure', { name, keepConnection: false })
        reconfigureRequested = true
        try {
          backendLeg.end('backend_reconfigure')
        } catch (error) {
          log('backendReconfigureFailed', { error: String(error?.message ?? error) })
        }
        return
      }
      // Kept connection: the puppet follows the restarted phase on its own
      // backend connection (the protocol library answers the finish and
      // re-enters configuration), and an attached client follows it on the
      // connection it holds. Neither is detached and no leg is ended.
      const begun = beginKeptMove({ kind: TRANSFER_KINDS.RECONFIGURE, reason: 'backend_reconfigure' })
      // The restarted phase is a new session state: the old configuration
      // replay and join prefix would otherwise sit beside it.
      cache.reset()
      pendingDialog.clear()
      pendingPacks.clear()
      // #1030: the player entries are kept. This round empties the client's own entry map —
      // it builds a new `ClientPacketListener` — so the entries are owed again, and the holder
      // is the only copy that survived the reset. Keeping them cannot invent a tab list line:
      // a replay sends an add only beside the body it belongs to.
      awaitingBackendLogin = true
      backendConfiguring = false
      log('backendReconfigure', {
        keepConnection: true,
        followed: begun.began,
        state: session.state,
        cacheReset: true
      })
      return
    }

    const policy = clientboundPolicy('play', name)
    if (policy.decision === DECISION.CONTROL) {
      handleControlDialog({ state: 'play', name, buffer, data })
      return
    }
    if (policy.decision === DECISION.BLOCK) {
      blockClientbound('play', name, policy, data)
      return
    }
    if (policy.decision === DECISION.PER_LEG) return // handled above; defensive
    if (policy.decision === DECISION.LIVE_ONLY) {
      const chatFrame = CHAT_FRAMES.has(name)
      if (chatFrame && !chatRelayAllowed(name, cfg.chat)) return
      if (chatFrame) metrics.chatRelayed++
      if (canDeliverPlay()) writeFrontRaw(buffer, { state: 'play', name })
      return
    }
    if (policy.decision === DECISION.CACHE_ONLY) {
      const pushed = cache.push('play', name, buffer, data)
      if (pushed.cached) metrics.framesCached++
      return
    }

    const pushed = cache.push('play', name, buffer, data)
    if (pushed.cached) metrics.framesCached++
    // #87: the first terrain frame is what lets a held move release its client.
    if (name === 'map_chunk') maybeCompleteReconfiguration()
    if (canDeliverPlay()) writeFrontRaw(buffer, { state: 'play', name })
    // #635: `respawn` is a new dimension, and the client's entity map goes with it
    // (src/core/state-cache.js flushes its entities on the same frame). The destroy and
    // the fresh spawn are owed *after* the frame that voided them, or the respawn would
    // take the puppet away again.
    if (name === 'respawn') {
      // #633: the frame states the body's game mode, and a client adopts it, so a
      // dimension change would put a spectator back in the body with its own body drawn
      // and no flight. Each spectator is told what it is again, right after the frame that
      // overwrote it, and the driver is not told anything: it is the body. The pair goes
      // before the entity frames below, so the world they carry lands on a camera.
      for (const channel of spectators.keys()) writeSpectatorMode({ channel })
      virtualPlayers.forget()
      if (spectators.size > 0) writeVirtualPlayers({ reason: 'respawn' })
    }
  }

  async function stop ({ reason = 'stopped' } = {}) {
    // No gate answer on the way out: the backend socket closes on the next
    // statement, so the answer would be a frame nobody receives.
    if (isAttached()) detachPlayer({ reason: `stopping:${reason}`, answerGate: false })
    try { backendLeg.end(reason) } catch {}
    log('stop', { reason })
  }

  const handle = {
    version: cfg.version,
    config: cfg,
    // The cache of the body this session is serving, read at the call because a
    // claim rebinds it (#260). A lane with no claim serves its configured body.
    get cache () { return cache },
    // The registry, so a rung or the panel can name every body the process holds
    // a cache for instead of assuming there is one.
    bodies,
    identity,
    session,
    metrics,
    on,
    log,
    logs: () => [...logs],
    // front pipeline call-ins (real front-leg adapter drives these). They run only
    // after start(), which is what wired them: a caller that reaches one first
    // reaches a leg nothing has registered on.
    processLoginStart,
    // #605: the client's own frames, which used to be a closure in start().
    frontServerbound,
    attachConfiguringPlayer,
    configuringReady,
    notePuppetDialogAnswer,
    noteClientSettings,
    attachPlayer,
    detachPlayer,
    abortTransfer,
    // #605: the backend pipeline, which start() registered by hand until the table
    // owned the three registrations. Each is one row of BACKEND_LEG_CALL_INS.
    backendFrame,
    backendEnd,
    backendError,
    // #258: the landing. The front leg calls this when a claim is granted, and it
    // is the only place a claim dials a body.
    connectClaimedBody,
    // #259: the body this session serves, whether it is up, and which body it holds,
    // which is what a picker row reads. The leg's setBodyServed call-in reaches this. A
    // lane that never wires it reads a row the way the list wrote it.
    // #597: this answers a picker row's question, which is about the body a claim has
    // landed on, and it is null while a claim is still dialling. `laneState` answers
    // a different question: the body the session is on, dialling or landed.
    //
    // #1209: `holds` is the body this lane cannot give up — the one a claim for another
    // row is refused over. A row reads it to tell "nothing can enter you now" from "a
    // claim is what dials you". The answer is `bodyAvailability`'s, taken with no body
    // asked for, so that it returns the body that holds the lane and not a verdict: the
    // claim's own dial asks the same module with the body it wants (#1015), and a second
    // copy of the rule here would let the row and the claim disagree.
    // #1223: `coming` is the body this lane has not let go of, while it is not up yet. A picker
    // row reads it to say `connecting` rather than `down` (src/core/picker.js, `pickerRowForBody`).
    bodyServed: () => {
      const held = bodyAvailability({
        body: null,
        served: claimDial !== null || backendSessionOpen ? claimBodyId() : null,
        claimed: claimHeldOnServedBody(),
        watched: spectators.size > 0,
        state: session.state
      }).held
      const up = servedBody() !== null
      // #1223: the body this lane is bringing up, asked of the module that owns the rule. A
      // session that has not let its body go (`LETS_GO`) is still bringing that body up,
      // whichever state it is in. It is asked here rather than read off `held` because `held`
      // answers a different question: whether a claim for another row can be dialled, which is
      // false while the faulted body's own socket is closed. A holder is named because that half
      // of the rule is not the one asked. A body the lane is dialling, and the body a fault put
      // into its retry, are this lane's while it brings them up, whether or not a claim stands on
      // them.
      const coming = up
        ? null
        : bodyAvailability({
            body: null,
            served: claimDial?.body ?? claimedBody,
            claimed: true,
            state: session.state
          }).held
      return { body: claimedBody, up, holds: held, coming }
    },
    // #597: the snapshot, beside the bags rather than in place of them. `metrics`
    // stays until the last reader of each counter moves, and no counter moves with
    // this function.
    laneState,
    // #261: a player asked for this body to end, from the picker's Disconnect verb.
    // It is the reversing act, and its refusals are the session's.
    disconnectBody,
    // #269: the spectator's two answers. `spectateBody` says whether a row names
    // the body this session serves, and `spectateView` replays that body to the one
    // channel that asked. #259 adds the third: a spectator's channel ended.
    spectateBody,
    spectateView,
    spectatorPose,
    spectatorLeft,
    // #22: the front leg reports the client answered the reconfiguration's
    // finish frame and is back in play on its own connection.
    frontReconfigured,
    // #1245: the front leg reports each connection's phase change here.
    frontConnectionPhase,
    notice: sendProxyNotice,
    // lifecycle:
    start,
    stop,
    get started () { return started },
    get attached () { return isAttached() },
    get backendViewDistance () { return backendViewDistance },
    get backendConfiguring () { return backendConfiguring },
    get pendingDialog () { return pendingDialog },
    get pendingPacks () { return pendingPacks },
    get frontPlayReady () { return frontPlayReady },
    // #22/#628: the move coordinator's derived views. The rungs read these
    // instead of inferring them from separate booleans.
    get move () { return move },
    get moveKind () { return move.kind },
    get clientReconfiguring () { return move.clientReconfiguring },
    get targetLoginReady () { return move.targetLoginReady },
    get restoring () { return move.restorePending },
    get backendSessionOpen () { return backendSessionOpen },
    // #258: the body a claim landed, or null. One body per session: a second
    // body's session is #1048, and its delivery is a channel's (#269).
    get claimedBody () { return claimedBody },
    get backendLeg () { return backendLeg },
    get frontLeg () { return frontLeg }
  }

  return handle
}

// --- CLI (no sockets; see docs/product-core.md for the --start plan) ---

export const USAGE = `monoplayer — one Minecraft account, one backend, many clients

Usage:
  node src/service/monoplayer.js --print-config     print the resolved config and exit
  node src/service/monoplayer.js --config <file>    load a JSON config
  node src/service/monoplayer.js --start            start the live legs (G1 + B1 lane)

Config (JSON via --config, then env, then defaults):
  MONOPLAYER_FRONT_HOST / MONOPLAYER_FRONT_PORT       front leg bind address
  MONOPLAYER_BACKEND_HOST / MONOPLAYER_BACKEND_PORT   puppet session target
  MONOPLAYER_PUPPET_ACCOUNT                           account selector: uuid, alias, or name
  MONOPLAYER_PUPPET_ACCOUNTS_DIR                      account tree (default .secrets/accounts)
  MONOPLAYER_PUPPET_UUID                              assertion: resolved account uuid must match
  MONOPLAYER_PUPPET_USERNAME                          assertion: resolved profile name must match
  MONOPLAYER_PUPPET_CACHE_DIR                         raw custody dir override (deprecated)
  MONOPLAYER_PUPPET_CACHE_ACCOUNT                     legacy selector (deprecated; ignored)
  MONOPLAYER_DIALOG_ACTION                            configuration-gate answer: first|last|<label substring>
  MONOPLAYER_ATTACH_WHITELIST                         attach whitelist file path
  MONOPLAYER_ALLOWED_SERVERS                          path to allowed-servers.json, the servers the picker
                                                      offers
  MONOPLAYER_ALLOWED_SERVERS_SEED                     path to the Git-committed allowed-servers.json,
                                                      which answers when the live file is missing or does
                                                      not parse
  MONOPLAYER_VERSION                                  protocol pin (default 26.1)
  MONOPLAYER_CHAT                                     read-only (default), commands, full, or off
  MONOPLAYER_OFFLINE_LEGS                             1 composes the offline front and backend legs, so the
                                                      lane needs no account, no custody chain and no
                                                      Microsoft auth. A test lane only, never the live
                                                      lane (default 0)
  MONOPLAYER_PICKER                                   1 serves a joining client the recorded configuration
                                                      baseline and the server picker when the lane has no
                                                      backend, and records the pick (default 0)
  MONOPLAYER_TRANSFER_KEEP_CONNECTION                 1 keeps the client's connection through a
                                                      followed transfer; 0 detaches it (default 1)
  MONOPLAYER_SKIN_SHOW_PUPPET                         1 sends the human's own player the puppet's skin
                                                      entry; 0 sends none (default 1)
  MONOPLAYER_RECONNECT_ATTEMPTS                       reconnects before giving up; 0 means unlimited
  MONOPLAYER_RECONNECT_MAX_DELAY_MS                   ceiling on the backoff between attempts
                                                      (default 60000)
  MONOPLAYER_PREAUTH_MAX_CONNECTIONS                  concurrent connections in the pre-auth window
                                                      (default 16)
  MONOPLAYER_PREAUTH_DEADLINE_MS                      how long one connection may stay in that window
                                                      (default 30000)
  MONOPLAYER_LOG                                      JSONL log file (default stdout)
  OTEL_EXPORTER_OTLP_ENDPOINT                         OTLP/HTTP collector base URL (telemetry off when unset)
  OTEL_SERVICE_NAME / OTEL_SERVICE_VERSION            telemetry service identity
  MONOPLAYER_JOURNAL_DIR                              exact packet journal directory (journal off when unset)
  MONOPLAYER_JOURNAL_MAX_BYTES                        one shard's seal threshold (default 67108864)
  MONOPLAYER_JOURNAL_MAX_TOTAL_BYTES                  journal directory budget, pruned on start and
                                                      after every seal (default 268435456)
  MONOPLAYER_JOURNAL_MAX_AGE_MS                       journal age cap, pruned the same way; 0 keeps
                                                      the byte budget alone (default 172800000, 48 hours)

--start brings up the live backend leg (authenticated puppet via the G1 token
custody in .secrets/accounts/<uuid>/), waits until the state cache holds the
backend configuration frames + join prefix (warm marker preferred), then
starts the front leg for whitelisted attaching players. See
docs/product-core.md and docs/custody.md.`

const has = (argv, name) => argv.includes(name)

export async function main (argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  if (has(argv, '--help') || (argv.length === 0)) {
    io.stdout.write(USAGE + '\n')
    return 0
  }
  if (has(argv, '--print-config')) {
    const docPath = flag(argv, '--config')
    const doc = docPath ? JSON.parse(await import('node:fs/promises').then(fs => fs.readFile(docPath, 'utf8'))) : {}
    io.stdout.write(JSON.stringify(loadConfig(doc), null, 2) + '\n')
    return 0
  }
  if (has(argv, '--start')) {
    // Live legs live behind a dynamic import: with no --start the CLI keeps
    // the pure-core property (no sockets, no minecraft-protocol load).
    const { startLive } = await import('./start-live.js')
    return startLive({ argv })
  }
  io.stdout.write(USAGE + '\n')
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { process.exitCode = code })
}
