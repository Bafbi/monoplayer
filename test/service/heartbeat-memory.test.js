// #1119: the lane's own memory, read at each heartbeat.
//
// The lane OOM-killed itself during a transfer at 505-517 MB, 94 s after start, and
// nothing in the tree measured memory: the heartbeat carried 39 counters and no heap.
// The process died with no curve, so the operator's only artifact was the stack trace.
//
// Two halves, because a sampler nothing calls is the drift AGENTS.md warns about. The
// sample is called and read here; the heartbeat's record is read off the source by brace
// matching, the way test/service/start-live.test.js reads #705's journal half, because no
// test drives startLive() itself: it opens sockets and a custody volume.
//
// `heapSizeLimit` is the field the ticket exists for. A V8 old space is sized from the
// cgroup when no flag names one, so a lane that dies at 505 MB under a 1 GiB container
// limit died at about half the memory it was allowed. That number, read at the next
// death, says which of the two it was.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import v8 from 'node:v8'
import { fileURLToPath } from 'node:url'

import { sampleMemory } from '../../src/service/start-live.js'
import { createStateCache, WARM_MARKER } from '../../src/core/state-cache.js'
import { synthAttach } from '../../src/core/join-synth.js'
import { createWireChecker, WIRE_CODES } from '../../src/core/wire-check.js'
import { blockAfter, topLevelNames } from '../support/source-scan.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DOC = fs.readFileSync(path.join(ROOT, 'docs', 'telemetry.md'), 'utf8')

test('#1119 the memory sample is the process heap, the resident set and the limit V8 sized', () => {
  const sample = sampleMemory()

  assert.deepEqual(Object.keys(sample).sort(),
    ['external', 'heapSizeLimit', 'heapTotal', 'heapUsed', 'rss'],
    'the five numbers the ticket names, and no sixth a reader has to explain')

  for (const [field, value] of Object.entries(sample)) {
    assert.equal(typeof value, 'number', field + ' is a number')
    assert.ok(Number.isFinite(value) && value > 0, field + ' is a measured byte count, not a placeholder')
  }
  assert.ok(sample.heapUsed <= sample.heapTotal,
    'the used heap is at most the total V8 committed (' + sample.heapUsed + ' <= ' + sample.heapTotal + ')')
  assert.ok(sample.heapTotal <= sample.heapSizeLimit,
    'and the committed heap is at most the limit V8 sized its old space to (' +
      sample.heapTotal + ' <= ' + sample.heapSizeLimit + ')')
  assert.ok(sample.rss >= sample.heapTotal,
    'the resident set holds the heap it committed (' + sample.rss + ' >= ' + sample.heapTotal + ')')
})

test('#1119 the limit is V8\'s own figure, and not a number this tree keeps', () => {
  assert.equal(sampleMemory().heapSizeLimit, v8.getHeapStatistics().heap_size_limit,
    'a second copy of the limit would answer for a flag the process does not hold')
})

test('#1119 the heartbeat record carries the sample under memory, read at the tick', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'service', 'start-live.js'), 'utf8')
  const body = blockAfter(source, "log('heartbeat', {", "log('heartbeat', { in src/service/start-live.js").body
  assert.match(body, /memory: sampleMemory\(\)/,
    'the record the tick writes carries the memory group, sampled at that tick')
})

// The structural half of the multiplier question, and the reason it cannot be one.
//
// The ticket's first candidate for the OOM is a per-channel copy: "each spectator channel
// holds its own replay buffer, and deliverEach writes the same frames to every one. Four
// channels of a 5,357-frame prefix is four copies." A replay's frame list is one object per
// frame, and that object carries the CACHE'S buffer and not a copy of it, so a list costs
// its frames' headers and nothing of their bytes. Four channels sharing one snapshot
// therefore cannot hold four copies of the terrain, whatever else they do.
//
// A replay that copied its buffers would make the candidate true and every number
// `tools/heap-curve.mjs replay` prints wrong at once. So it is asserted here, on the real
// builder, and not left to a measurement a reader has to re-run.
test('#1119 a replayed frame carries the cache\'s buffer, so N channels share one copy', () => {
  const cache = createStateCache()
  cache.push('play', 'login', Buffer.alloc(1, 1), { entityId: 42, viewDistance: 10 })
  cache.push('play', 'chunk_batch_start', Buffer.alloc(1, 1), {})
  const terrain = Buffer.alloc(4096, 7)
  cache.push('play', 'map_chunk', terrain, { x: 0, z: 0 })
  cache.push('play', WARM_MARKER, Buffer.alloc(1, 2), {})

  const snapshot = cache.snapshot()
  const first = synthAttach({ snapshot, pose: { x: 1, y: 2, z: 3 }, teleportId: 0 })
  const second = synthAttach({ snapshot, pose: { x: 1, y: 2, z: 3 }, teleportId: 0 })

  const mine = list => list.find(frame => frame.name === 'map_chunk')?.buffer ?? null
  assert.equal(mine(first.frames), terrain, 'the replay hands out the cache\'s own buffer')
  assert.equal(mine(second.frames), terrain, 'and a second replay hands out that same buffer')
  assert.equal(mine(first.frames), mine(second.frames),
    'two channels sharing one snapshot hold one copy of the terrain, which is what makes a ' +
    'per-channel copy impossible here rather than merely unmeasured')
})

// The ticket's second candidate: "it is refused as too_large, but a refused frame has
// usually been parsed and decoded first; if the refusal happens after allocation, every
// join pays 6.7 MB that nothing frees."
//
// The source settles the parse: the size check is the third branch of `check`, above the
// deserializer, so a frame that is refused was never parsed and no decode is paid for it. A
// case that only measured the heap could not say why, and this is the why.
//
// What such a frame DOES cost is a different question with a different answer, and this
// comment used to get it wrong. It does not reach the state cache and it does not reach the
// pack holder: `src/core/pending-resource-pack.js` says in its own header that a pack is
// kept out of the cache on purpose. A frame that big is held by whichever holder claims its
// name, and for a resource pack that is `createPendingResourcePacks`, which
// `mise run heap -- pack` measures at one copy per entry. That holder is bounded in entries
// (#1123): the pack held longest goes when a session outgrows the bound, so what this lane can
// retain there is the bound's number of frames and no more.
//
// Proved by running it, and not by reading it: the buffer below is not a packet at all, so
// a checker that parsed before it measured would answer `parse_error`. It answers
// `too_large`, which is the size check getting there first.
test('#1119 the wire checker refuses an oversized frame before it parses one', () => {
  const checker = createWireChecker()
  const oversized = Buffer.alloc(6_694_552, 0xff)
  const result = checker.check({ state: 'play', name: 'recipe_book_add', buffer: oversized })

  assert.equal(result.code, WIRE_CODES.TOO_LARGE,
    'a 6.7 MB frame the lane logged as too_large is refused for its size')
  assert.equal(result.code === WIRE_CODES.PARSE_ERROR, false,
    'and not for its bytes, which would mean the frame had been parsed first: the ' +
    'refusal costs no decode, so the candidate that every join pays 6.7 MB of parse is dead')
  assert.equal(checker.stats.tooLarge, 1, 'the refusal is counted as the size refusal it is')
  assert.equal(result.total, oversized.length, 'and it names the size it refused')
})

// The reading the next death is taken with has to outlive this branch, and the scripts it
// was taken with did not: they were `.scratch/`, which is gitignored. `tools/heap-curve.mjs`
// is the committed form, and this holds its verbs to the subjects it names, so the command a
// reader is given is one that answers.
test('#1119 the curve tool answers each question the ticket asked, by name', () => {
  const source = fs.readFileSync(path.join(ROOT, 'tools', 'heap-curve.mjs'), 'utf8')
  const verbs = source.match(/const VERBS = \[([^\]]+)\]/)
  assert.ok(verbs !== null, 'tools/heap-curve.mjs declares its verbs in one list')
  const named = verbs[1].split(',').map(verb => verb.trim().replace(/^'|'$/g, '')).filter(Boolean)

  // `watchers` is the ticket's own comparison, "the heap after a full transfer with one
  // client, and with three". A tool that measured only the one-client case would answer the
  // ticket's central question with half of it.
  assert.deepEqual(named.sort(), ['channels', 'pack', 'replay', 'transfer', 'watchers', 'wirecheck'],
    'one verb per candidate the ticket named, the one-client and three-channel pair, and the wire checker beside them')

  // Every verb is in the dispatch table, which is what actually runs. A regex over the whole
  // source would pass on a mention in a comment; `COMMANDS` is the one place a verb reaches a
  // function, so it is the one place this reads.
  const dispatch = blockAfter(source, 'const COMMANDS = {', 'the COMMANDS table in tools/heap-curve.mjs').body
  for (const verb of named) {
    assert.match(dispatch, new RegExp('\\b' + verb + '\\b'),
      'tools/heap-curve.mjs names ' + verb + ' in VERBS and dispatches nothing for it, so the ' +
      'command a reader is given would exit having measured nothing')
    assert.match(source, new RegExp('function ' + verb + ' \\(|const ' + verb + ' ='),
      'tools/heap-curve.mjs has no function for the verb ' + verb)
  }
  assert.match(source, /global\.gc\(\)/,
    'and every reading follows a collect, because an uncollected figure is the one figure that is never the answer')
  assert.match(source, /--expose-gc/,
    'and the tool refuses to run without it rather than printing a number a reader would trust')
})

// A measurement labelled with a number it did not produce is the defect this case exists
// for, and it was live in the first version: every verb printed `prefixFrames: 5357` while
// the chunk ring (`maxChunks: 1024`) evicted the terrain down to 1033 replayed frames. The
// run was sound and its label was not, and no case could tell, because nothing compared the
// prefix a verb asks for against the frames the core says it replayed.
test('#1119 a curve verb reports the replay it measured, not the prefix it asked for', () => {
  const source = fs.readFileSync(path.join(ROOT, 'tools', 'heap-curve.mjs'), 'utf8')

  // Both verbs that replay a prefix, so a third cannot be added with the old label.
  for (const verb of ['transfer', 'watchers']) {
    const at = source.indexOf('function ' + verb + ' ()')
    assert.ok(at > -1, 'tools/heap-curve.mjs declares a ' + verb + ' verb')
    const body = blockAfter(source.slice(at), 'function ' + verb + ' ()', 'the ' + verb + ' verb').body
    assert.match(body, /framesReplayedLastTransfer: replayed/,
      verb + ' reports the frames the core replayed, read from its counter')
    assert.match(body, /prefixFramesRequested: PREFIX_FRAMES/,
      verb + ' names the prefix it asked for as exactly that, a request')
    assert.match(body, /replayShorterThanPrefix: replayed < PREFIX_FRAMES/,
      verb + ' says so on the record when the replay is shorter than the prefix, which is how ' +
      'a run that measured the cache bound instead of the prefix is caught by reading')
  }
})

// The guard #1119 found missing. Nothing compared the record's own key list to the table
// that documents it, and this change's first draft deleted the `attached` row outright while
// the gate stayed green: a replaced row is not an added one, and no case could tell.
//
// One direction, the one a reader needs: every field the record writes is named in the
// table. The other direction is not asserted, because the table documents groups by a
// projection the record does not carry: `sizes.{…}` is one row for eight keys, and
// `backendFrames.names.*` names a map whose entries are counted, not written.
test('#1119 every field the heartbeat record writes is named in its table', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'service', 'start-live.js'), 'utf8')
  const written = topLevelNames(blockAfter(source, "log('heartbeat', {", "log('heartbeat', { in src/service/start-live.js").body)

  // The first cell of every row, which is where a row names the fields it documents.
  const documented = DOC.split('\n')
    .filter(line => line.startsWith('| `'))
    .map(line => line.split('`')[1])

  const groups = { groups: ['bodies', 'channels'], front: ['front'], wire: ['wire'], account: ['account'],
    telemetry: ['telemetry'], journal: ['journal'], sizes: ['sizes'], metrics: ['metrics'] }
  const missing = written.filter(field => {
    const named = groups[field] ?? [field]
    return !named.every(name => documented.some(row => row === name || row.startsWith(name + '.')))
  })
  assert.deepEqual(missing, [],
    'docs/telemetry.md\'s heartbeat table does not name: ' + missing.join(', ') +
    '. Every field the tick writes gets a row, or the reader meets a number with no page.')
})

test('#1119 the heartbeat table documents every field of the group', () => {
  const cells = DOC.split('\n')
    .filter(line => line.startsWith('| `memory.'))
    .map(line => line.slice(0, line.indexOf('|', 1)))
  assert.equal(cells.length, 1, 'the group is one row, beside the one-row groups above it')

  // A row names its first field in full and repeats it as `.field` after that, which is
  // the shape every multi-field row in this table already has (see `metrics.backendFrames`
  // and `.configFrames`). So a field is documented by either spelling, and the guard
  // reads the pair rather than forcing one row to repeat a prefix it has already written.
  // The list is `sampleMemory`'s own keys, not a second copy of them. A field added to the
  // sampler and not to the table fails here without anybody editing this line, which is what
  // the rest of the tree does for a group it samples (`heartbeat-groups.test.js`).
  for (const field of Object.keys(sampleMemory())) {
    assert.ok(cells[0].includes('`memory.' + field + '`') || cells[0].includes('`.' + field + '`'),
      'docs/telemetry.md\'s heartbeat table names memory.' + field + ', the field an operator reads')
  }
})
