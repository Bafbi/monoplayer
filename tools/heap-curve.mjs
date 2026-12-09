#!/usr/bin/env node
// One memory question per command, against a fake integration.
//
//   node tools/heap-curve.mjs transfer [n]     the heap across n transfers of one lane
//   node tools/heap-curve.mjs watchers [n]     the same, one client against three channels
//   node tools/heap-curve.mjs channels [n]     the heap across n spectator landings
//   node tools/heap-curve.mjs replay [n]       the heap across n synthesised replays
//   node tools/heap-curve.mjs pack [n]         the heap across n held resource packs
//   node tools/heap-curve.mjs wirecheck [n]    the heap across n wire-checked frames
//
// Every reading follows a full collect, so a figure is what the process holds and not what
// it has not yet collected. That needs --expose-gc, so the task names it and this file does
// not ask a reader to remember it:
//
//   mise run heap -- transfer 10
//
// The question every verb answers (#1119): the lane OOM-killed itself during a transfer at
// 505-517 MB, 94 s after start. A heap that dies that fast is a leak or a multiplier, and
// the two are told apart by whether the heap returns to its baseline once the work
// settles. Each command prints one JSON record per reading and a summary whose `verdict`
// is the answer: `freed` is work that releases what it allocated, `retained` is work that
// does not.
//
// Read `freed` as narrowly as it is written. It means the HEAP returned, so the frame
// and object churn of that path cannot exhaust V8. It does not mean the path holds
// nothing: `pack` is the case that proves the difference, because 19 MB of pack bytes
// live in `external` the whole time and a heap curve cannot see one byte of it. Those
// bytes can still end a process, at the container's limit rather than V8's, so a verb
// that reads `external` is the only one that answers a question about them.
//
// Which figure answers which question:
//
//   heapUsed   churn on the V8 heap. Exhausting it is "Ineffective mark-compacts near
//              heap limit", the sentence this lane died with.
//   external   buffers at or over Buffer.poolSize, which V8 allocates outside the heap.
//   rss        both of those plus the code, the stack, and freed-but-unreturned buffers.
//              Exhausting it is the kernel killing the container.
//
// The seam is the fake-integration rig (test/support/harness.js), because memory is the
// one thing a live lane cannot be asked about: the lane that died is gone, and a
// reproduction that dials a real server takes the lane offline. Nothing here reaches a
// cluster, a socket, or a secret.
//
// --prefix-frames is the join prefix's size, and the lane's own readiness line read
// `prefixFrames=5357`. --frame-bytes and --pack-bytes set the weight of one frame.
//
// `prefixFrames` is what the engagement REPORTED, and a rig that stacks a bigger prefix
// than the cache can hold measures the cache's bound instead of the prefix. The chunk ring
// is `maxChunks: 1024` (`src/core/state-cache.js`), so 5357 chunks delivered after the warm
// are evicted down to 1024 and the replay carries 1033 frames, not 5357. The summaries print
// `framesReplayed` beside the label for exactly this reason: read the two together, and a
// replay far shorter than the prefix says the run measured the ring and not the prefix.
//
// `transfer` and `watchers` are the ticket's own comparison, and it names both: "the heap
// after a full transfer with one client, and with three. That tells a multiplier from a
// leak." `transfer` is one driver. `watchers` is one driver and two spectators on a
// CLAIMED body, which is three channels and three replays of the same terrain.
//
// Two readings deserve a word, because both were wrong first:
//
//   A buffer at or over Buffer.poolSize (4 KiB) is allocated OUTSIDE the V8 heap. It
//   counts in `external` and `rss` and never in `heapUsed`, and it cannot produce
//   "Ineffective mark-compacts near heap limit". So `pack` reads external, and a heap
//   figure over big buffers answers nothing.
//
//   A warm-up is part of the baseline. The wire checker's first parse builds protodef's
//   protocol tables, about 8.7 MB once, and a baseline taken before them reads that
//   startup cost as a per-frame leak. `wirecheck` warms first.
import { landABody, makeCore, warmACore } from '../test/support/harness.js'
import { pickSlug } from '../src/core/picker.js'
import { createPendingResourcePacks } from '../src/core/pending-resource-pack.js'
import { createStateCache, WARM_MARKER } from '../src/core/state-cache.js'
import { createWireChecker } from '../src/core/wire-check.js'
import { synthAttach } from '../src/core/join-synth.js'

const VERBS = ['transfer', 'channels', 'replay', 'pack', 'wirecheck', 'watchers']
const PLAYER = '0d8ea4d6-0b44-472b-b0d3-bb3db38c2a44'
const MOVED_TO = Object.freeze({ host: 'sky-2.excalia.fr', port: 25565 })
const WATCHED = Object.freeze({ host: '127.0.0.1', port: 25566 })
const WATCHED_BODY = Object.freeze({ body: pickSlug(WATCHED.host + ':' + WATCHED.port), target: WATCHED })

// A run without --expose-gc reports what the collector has not reached yet, which is the
// one figure that is never the answer. Refused rather than printed with a warning.
if (typeof global.gc !== 'function') {
  process.stderr.write('heap-curve: run with --expose-gc, or every reading is uncollected garbage\n')
  process.exit(2)
}

const argv = process.argv.slice(2)
const verb = argv[0] ?? ''
if (!VERBS.includes(verb)) {
  process.stderr.write('heap-curve: expected one of ' + VERBS.join(', ') + ', got ' + JSON.stringify(verb) + '\n')
  process.exit(2)
}

function option (name, fallback) {
  const at = argv.indexOf('--' + name)
  if (at === -1) return fallback
  const value = Number(argv[at + 1])
  if (!Number.isFinite(value) || value < 1) {
    process.stderr.write('heap-curve: --' + name + ' needs a positive number\n')
    process.exit(2)
  }
  return value
}

const count = Number(argv[1] ?? 10)
if (!Number.isFinite(count) || count < 1) {
  process.stderr.write('heap-curve: the count must be a positive number\n')
  process.exit(2)
}
const PREFIX_FRAMES = option('prefix-frames', 5357)
const FRAME_BYTES = option('frame-bytes', 2048)
const PACK_BYTES = option('pack-bytes', 6_694_552)

const mb = bytes => Math.round(bytes / 1024 / 1024 * 100) / 100
const print = record => process.stdout.write(JSON.stringify(record) + '\n')

// One reading of what the process holds, after two full collects. The second collect is
// not decoration: the first frees what the reading itself allocates, and one is not
// enough to reach a generation the last allocation created.
function read () {
  global.gc()
  global.gc()
  const used = process.memoryUsage()
  return { heapUsed: used.heapUsed, heapTotal: used.heapTotal, external: used.external, rss: used.rss }
}

// The answer, as one word and the number behind it.
//
// The threshold is per unit and absolute rather than relative to one unit's own cost. A
// relative test divides the run's noise by the unit count and calls the remainder a
// ratchet, which is what a first version of this did: six transfers that each settled back
// to within 3 KB read as "retained: 0.06 MB". Memory this kind of measurement cannot
// resolve is not a leak, and a leak worth writing a ticket about is not 3 KB.
//
// NOISE_BYTES_PER_UNIT is 256 KiB: far above the couple of KB a settling transfer leaves,
// and far below the hundreds of MB that exhausts the lane. A residue under it is noise,
// and one over it is a ratchet the next reader can act on.
const NOISE_BYTES_PER_UNIT = 256 * 1024

function verdictOf ({ residue, units = count }) {
  const perUnit = Math.round(residue / units)
  const flat = Math.abs(perUnit) < NOISE_BYTES_PER_UNIT
  return flat
    ? 'freed: ' + units + ' units left ' + mb(residue) + ' MB, which is ' + mb(perUnit) +
      ' MB a unit and under the ' + mb(NOISE_BYTES_PER_UNIT) + ' MB this measurement resolves'
    : 'retained: ' + units + ' units left ' + mb(residue) + ' MB, ' + mb(perUnit) + ' MB a unit'
}

function chunkFrames (bytes, frames) {
  return Array.from({ length: frames }, (_, index) => ({
    name: 'map_chunk', buffer: Buffer.alloc(bytes, index % 251), data: { x: index % 64, z: Math.floor(index / 64) }
  }))
}

// transfer.test.js's own `landOnTarget`: the client keeps its connection and re-enters
// configuration, which is the #22 path and the shape the OOM happened in.
function transferAndLand (rig) {
  rig.backendLeg.deliver({ state: 'play', name: 'transfer', buffer: Buffer.from('transfer'), data: MOVED_TO })
  rig.clock.tick(1000)
  for (const name of ['registry_data', 'select_known_packs', 'finish_configuration']) {
    rig.backendLeg.deliver({ state: 'configuration', name, data: {} })
  }
  rig.frontLeg.clientReconfigured({ name: 'Bafbi', uuid: PLAYER })
  rig.backendLeg.deliver({ state: 'play', name: 'login', data: { entityId: 7 } })
  rig.backendLeg.deliver({ state: 'play', name: 'game_state_change', data: { reason: 13, gameMode: 0 } })
  rig.backendLeg.deliver({ state: 'play', name: 'map_chunk', data: { x: 0, z: 0 } })
  rig.backendLeg.deliver({ state: 'play', name: 'chunk_batch_finished', data: {} })
  if (rig.core.session.state !== 'attached') {
    throw new Error('the client did not land: ' + rig.core.session.state)
  }
}

// One lane, n transfers. One rig for the whole run, because a rig per transfer would
// measure the rigs.
function transfer () {
  const rig = makeCore()
  warmACore(rig)
  for (const frame of chunkFrames(FRAME_BYTES, PREFIX_FRAMES)) rig.backendLeg.deliver({ state: 'play', ...frame })
  rig.clock.tick(1000)
  rig.frontLeg.loginStart({ name: 'Bafbi', uuid: PLAYER })
  if (rig.core.attachPlayer({ name: 'Bafbi', uuid: PLAYER }).attached !== true) {
    throw new Error('the client did not attach')
  }

  const baseline = read()
  print({ phase: 'baseline', prefixFrames: PREFIX_FRAMES, frameBytes: FRAME_BYTES,
    heapUsedMB: mb(baseline.heapUsed), externalMB: mb(baseline.external), rssMB: mb(baseline.rss) })

  const settles = []
  for (let index = 1; index <= count; index++) {
    const before = read()
    transferAndLand(rig)
    const after = read()
    settles.push(after.heapUsed)
    print({ phase: 'transfer', transfer: index, heapUsedBefore: before.heapUsed, heapUsedAfter: after.heapUsed,
      deltaBytes: after.heapUsed - before.heapUsed, rssAfter: after.rss, externalAfter: after.external,
      framesReplayed: rig.core.metrics.framesReplayed, cacheFrames: rig.core.cache.stats().sizes })
  }

  const residue = settles.at(-1) - settles[0]
  // The replay's own length, read from the core's counter rather than from the argument. A
  // summary that says `prefixFrames: 5357` beside a 1033-frame replay is two statements that
  // disagree, and only one of them is measured.
  const replayed = rig.core.metrics.framesReplayed
  print({ phase: 'summary', verb: 'transfer', units: count,
    prefixFramesRequested: PREFIX_FRAMES, framesReplayedLastTransfer: replayed,
    replayShorterThanPrefix: replayed < PREFIX_FRAMES,
    firstSettleMB: mb(settles[0]), lastSettleMB: mb(settles.at(-1)), ratchetMB: mb(residue),
    multiplierOverRun: Math.round((settles.at(-1) / settles[0]) * 100) / 100,
    verdict: verdictOf({ residue }) })
}

// The ticket's own comparison: "the heap after a full transfer with one client, and with
// three." One driver and two spectators on a CLAIMED body, so three channels and three
// replays of one terrain, then n transfers through the kept connection. The number that
// separates a multiplier from a leak is this residue against `transfer`'s on the same rig:
// three channels holding a copy each would read about three times as much per transfer.
function watchers () {
  const rig = makeCore({ config: { picker: true } })
  rig.frontLeg.claim(WATCHED_BODY.body, { name: 'Pilot' })

  return landABody(rig, WATCHED_BODY, { pose: { x: 1, y: 2, z: 3 } }).then(() => {
    for (const frame of chunkFrames(FRAME_BYTES, PREFIX_FRAMES)) {
      rig.backendLeg.deliver({ state: 'play', ...frame })
    }
    // The driver's own attach, then two spectators: three channels, three replays.
    rig.frontLeg.loginStart({ name: 'Pilot', uuid: PLAYER })
    if (rig.core.attachPlayer({ name: 'Pilot', uuid: PLAYER }).attached !== true) {
      throw new Error('the driver did not attach')
    }
    for (let index = 0; index < 2; index++) {
      const view = rig.core.spectateView({ name: 'Watcher' + index, channel: 'watch-' + index })
      if (view.watching !== true) throw new Error('spectator ' + index + ' did not land: ' + view.reason)
    }

    const baseline = read()
    print({ phase: 'baseline', verb: 'watchers', channels: 3, prefixFrames: PREFIX_FRAMES,
      frameBytes: FRAME_BYTES, heapUsedMB: mb(baseline.heapUsed), rssMB: mb(baseline.rss) })

    const settles = []
    for (let index = 1; index <= count; index++) {
      const before = read()
      transferAndLand(rig)
      const after = read()
      settles.push(after.heapUsed)
      print({ phase: 'transfer', transfer: index, channels: 3,
        heapUsedBefore: before.heapUsed, heapUsedAfter: after.heapUsed,
        deltaBytes: after.heapUsed - before.heapUsed, framesReplayed: rig.core.metrics.framesReplayed })
    }

    const residue = settles.at(-1) - settles[0]
    const replayed = rig.core.metrics.framesReplayed
    print({ phase: 'summary', verb: 'watchers', units: count, channels: 3,
      prefixFramesRequested: PREFIX_FRAMES, framesReplayedLastTransfer: replayed,
      replayShorterThanPrefix: replayed < PREFIX_FRAMES,
      firstSettleMB: mb(settles[0]), lastSettleMB: mb(settles.at(-1)), ratchetMB: mb(residue),
      verdict: verdictOf({ residue }) })
  })
}

// One warm body, n spectator landings: the ticket's "each channel holds its own replay
// buffer" candidate. The comparison is the growth per channel against the terrain it
// replays, so a copy reads as one channel costing about what the body holds.
function channels () {
  const claimed = { body: pickSlug(WATCHED.host + ':' + WATCHED.port), target: WATCHED }
  const chunks = Array.from({ length: PREFIX_FRAMES }, (_, index) => ({ x: index % 64, z: Math.floor(index / 64) }))
  const rig = makeCore({ config: { picker: true } })

  return landABody(rig, claimed, { pose: { x: 1, y: 2, z: 3 } }).then(() => {
    for (const chunk of chunks) {
      rig.backendLeg.deliver({ state: 'play', name: 'map_chunk', buffer: Buffer.alloc(FRAME_BYTES, chunk.x % 251), data: chunk })
    }
    const terrain = rig.core.cache.stats().chunkBytes
    const before = read()
    print({ phase: 'baseline', body: claimed.body, frameBytes: FRAME_BYTES,
      terrainMB: mb(terrain), cacheFrames: rig.core.cache.stats().sizes, heapUsedMB: mb(before.heapUsed) })

    const landings = []
    for (let index = 0; index < count; index++) {
      const view = rig.core.spectateView({ name: 'Watcher' + index, channel: 'watch-' + index })
      if (view.watching !== true) throw new Error('spectator ' + index + ' did not land: ' + view.reason)
      const after = read()
      landings.push(after.heapUsed)
      print({ phase: 'channel', channel: index + 1, replayed: view.replayed, refused: view.refused,
        growthBytes: after.heapUsed - before.heapUsed, growthPerChannelBytes: Math.round((after.heapUsed - before.heapUsed) / (index + 1)) })
    }

    const growth = landings.at(-1) - before.heapUsed
    const perChannel = Math.round(growth / count)
    print({ phase: 'summary', verb: 'channels', units: count, terrainMB: mb(terrain),
      growthMB: mb(growth), perChannelBytes: perChannel,
      // Under half the terrain per channel is a shared prefix; a copy reads as 1.0 or more.
      copiesOfTerrainPerChannel: terrain === 0 ? null : Math.round((perChannel / terrain) * 100) / 100,
      verdict: terrain !== 0 && perChannel > terrain / 2
        ? 'retained: each landing holds about the terrain again'
        : 'freed: each landing holds a fraction of the terrain, so the channels share one copy' })
  })
}

// n synthesised replays. A frame the synthesiser emits carries the cache's buffer and not
// a copy, so a list costs its frames' headers and nothing of their bytes.
function replay () {
  const cache = createStateCache()
  cache.push('play', 'login', Buffer.alloc(1, 1), { entityId: 42, viewDistance: 10 })
  cache.push('play', 'game_state_change', Buffer.alloc(1, 1), { reason: 13, gameMode: 0 })
  cache.push('play', 'chunk_batch_start', Buffer.alloc(1, 1), {})
  for (const frame of chunkFrames(FRAME_BYTES, PREFIX_FRAMES)) {
    cache.push('play', frame.name, frame.buffer, frame.data)
  }
  cache.push('play', WARM_MARKER, Buffer.alloc(1, 2), {})
  if (!cache.warm) throw new Error('the fixture cache did not warm, so there is no prefix to replay')

  const snapshot = cache.snapshot()
  const before = read()
  print({ phase: 'baseline', prefixFrames: PREFIX_FRAMES, frameBytes: FRAME_BYTES,
    cacheFrames: cache.stats().sizes, heapUsedMB: mb(before.heapUsed) })

  const costs = []
  let built = 0
  for (let index = 1; index <= count; index++) {
    const startedAt = read()
    const synthesized = synthAttach({ snapshot, pose: { x: 1, y: 2, z: 3 }, teleportId: 0 })
    built = synthesized.frames.length
    const finishedAt = read()
    costs.push(finishedAt.heapUsed - startedAt.heapUsed)
    print({ phase: 'replay', build: index, frames: synthesized.frames.length,
      costBytes: finishedAt.heapUsed - startedAt.heapUsed, bytesPerFrame: Math.round((finishedAt.heapUsed - startedAt.heapUsed) / synthesized.frames.length) })
    // The list is dropped, which is what a transfer does with it.
    synthesized.frames.length = 0
  }

  const residue = read().heapUsed - before.heapUsed
  const one = Math.round(costs.reduce((sum, cost) => sum + cost, 0) / costs.length)
  // The replay's length is the list the builder returned, not the prefix it was asked for.
  // `transfer` and `watchers` learned that the hard way: a summary naming the request
  // instead of the measurement states a number nothing took.
  print({ phase: 'summary', verb: 'replay', units: count,
    prefixFramesRequested: PREFIX_FRAMES, framesReplayedLastBuild: built,
    replayShorterThanPrefix: built < PREFIX_FRAMES,
    costPerBuildMB: mb(one), residueMB: mb(residue), allBuildsMB: mb(one * count),
    // A build's cost is what it allocates; the residue is what it keeps. A build that
    // keeps nothing leaves the residue flat however many are run.
    verdict: verdictOf({ residue }) })
}

// n held resource packs. The holder keeps each frame verbatim, one entry per uuid, and it is
// bounded in entries (#1123), oldest dropped first. This verb raises the bound to the count it
// was asked for, so what it prints is the cost of a frame and not the point where that bound
// bit. Read in external, because a pack this size is allocated outside the V8 heap.
//
// This measures a HELD pack. It does not measure a REFUSED frame, which is a different
// fact about the same bytes: the wire checker refuses a frame over `maxFrameBytes` before
// it parses, so the refusal itself costs no decode and no allocation (`wirecheck` measures
// what a checked frame costs). The two answer "what does the holder keep" and "what does the
// check cost", and a row that labels one with the other states a fact nothing measured.
function pack () {
  const holder = createPendingResourcePacks({ maxPacks: Math.max(1, Math.ceil(count)) })
  const before = read()
  print({ phase: 'baseline', packBytes: PACK_BYTES, externalMB: mb(before.external) })

  for (let index = 0; index < count; index++) {
    holder.add({
      state: 'play',
      name: 'add_resource_pack',
      buffer: Buffer.alloc(PACK_BYTES, index),
      data: { uuid: '00000000-0000-4000-8000-00000000000' + index }
    })
    const after = read()
    print({ phase: 'pack', pack: index + 1, held: holder.list('play').length,
      externalGrowthMB: mb(after.external - before.external),
      copiesPerPack: Math.round((after.external - before.external) / PACK_BYTES / (index + 1) * 100) / 100 })
  }

  const residue = read().external - before.external
  const held = holder.list('play').length
  print({ phase: 'summary', verb: 'pack', units: count, packMB: mb(PACK_BYTES), heldMB: mb(residue),
    copiesPerPack: Math.round(residue / PACK_BYTES / count * 100) / 100,
    entriesHeld: held,
    freedBy: 'clear(), which an ordinary teardown calls and a followed transfer does not (#1095)',
    // No threshold here, unlike the other verbs: this verb raised the bound past the count it
    // was asked for, so the holder keeps every frame it is handed and the number is the entry
    // count times the pack size by construction.
    verdict: 'retained: ' + held + ' packs and ' + mb(residue) + ' MB of their bytes, held verbatim' })

  // The clear is measured, not asserted. A summary that claims an entry count it did not
  // read is the kind of number this tree refuses everywhere else.
  holder.clear()
  const cleared = read()
  print({ phase: 'cleared', externalAfterClearMB: mb(cleared.external), entriesAfterClear: holder.list('play').length,
    freedMB: mb(residue - (cleared.external - before.external)) })
}

// n wire-checked frames. The checker copies the buffer and parses a packet per frame, so
// this is a rate and not a retention, and the answer should be that nothing is left.
function wirecheck () {
  const checker = createWireChecker()
  const frame = Buffer.alloc(FRAME_BYTES, 3)
  // Warm the deserializer: its first parse builds protodef's protocol tables, about
  // 8.7 MB once, which a baseline taken before them reads as a per-frame leak.
  for (let index = 0; index < 16; index++) checker.check({ state: 'play', name: 'map_chunk', buffer: frame })

  const before = read()
  const startedAt = process.hrtime.bigint()
  const codes = {}
  for (let index = 0; index < count; index++) {
    const result = checker.check({ state: 'play', name: 'map_chunk', buffer: frame })
    codes[result.code] = (codes[result.code] ?? 0) + 1
  }
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6
  const after = read()
  const residue = after.heapUsed - before.heapUsed
  print({ phase: 'summary', verb: 'wirecheck', units: count, frameBytes: FRAME_BYTES, codes,
    msPerFrame: Math.round(elapsedMs / count * 1000) / 1000,
    heapGrowthMB: mb(residue), allCopiesMB: mb(FRAME_BYTES * count),
    verdict: verdictOf({ residue }) })
}

const COMMANDS = { transfer, watchers, channels, replay, pack, wirecheck }
await COMMANDS[verb]()
