// B1 target: state-cache classification, bounds, overflow, snapshot grouping.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  createStateCache,
  classifyPlay,
  classifyConfig,
  KEYED_OPERATION_FRAMES,
  LATEST_FRAMES,
  LATEST_ONE_PER_PLAYER,
  LATEST_SELECTORS,
  OPERATION_SELECTORS,
  GAME_STATE_DISPOSITION,
  GAME_STATE_REASONS,
  GENERIC_CANDIDATES,
  GENERIC_FRAMES,
  REASON_KEYED_FRAME,
  gameStateReasonKept
} from '../../src/core/state-cache.js'
import { DECISION, NOT_REPLAYABLE, clientboundPolicy, mayCrossToFront } from '../../src/core/clientbound-policy.js'
import { replayFrames } from '../../src/core/join-synth.js'

const buf = label => Buffer.from(`cache:${label}`)

test('classification: per-leg-owned play frames are never cached', () => {
  for (const name of ['keep_alive', 'position', 'player_chat', 'profileless_chat', 'hide_message', 'system_chat', 'ping', 'bundle_delimiter']) {
    assert.equal(classifyPlay(name).domain, 'drop', name)
  }
})

test('bundle delimiters are dropped; enclosed packets remain cacheable', () => {
  const cache = createStateCache()
  cache.push('play', 'bundle_delimiter', buf('bundle_delimiter'), {})
  cache.push('play', 'add_entity', buf('add_entity'), { entityId: 5 })
  cache.push('play', 'bundle_delimiter', buf('bundle_delimiter'), {})
  const snapshot = cache.snapshot()
  assert.equal(snapshot.prefix.some(f => f.name === 'bundle_delimiter'), false)
  assert.equal(snapshot.prefix.some(f => f.name === 'add_entity'), true)
})

test('classification: chunk/block/entity/inventory/latest/generic domains', () => {
  assert.deepEqual(classifyPlay('map_chunk'), { domain: 'chunk', op: 'set' })
  assert.deepEqual(classifyPlay('unload_chunk'), { domain: 'chunk', op: 'remove' })
  assert.equal(classifyPlay('block_update').domain, 'block')
  assert.equal(classifyPlay('entity_metadata').domain, 'entity')
  assert.equal(classifyPlay('window_items').domain, 'inventory')
  assert.equal(classifyPlay('update_health').domain, 'latest')
  // #1217: `health` is the fixture spelling, not the live name, so it holds no
  // latest slot and falls to the generic ring where a fixture's frame belongs.
  assert.equal(classifyPlay('health').domain, 'generic')
  assert.equal(classifyPlay('sound_effect').domain, 'generic')
  // #1028: the spelling the fakes use follows the family. `bossbar` is the
  // same state as the blocked `boss_bar`, so a fake that still sends it is
  // dropped too and cannot replay the family the policy refuses.
  assert.equal(classifyPlay('bossbar').domain, 'drop')
})

test('classification: configuration keep-alives drop, unknown config frames cache', () => {
  assert.equal(classifyConfig('keep_alive').domain, 'drop')
  assert.equal(classifyConfig('ping').domain, 'drop')
  assert.equal(classifyConfig('pong').domain, 'drop')
  assert.equal(classifyConfig('registry_data').domain, 'config')
})

test('classification: 26.2 entity names share the entity domain, relative moves stay generic', () => {
  // GitHub issue #23: the entity domain held the pre-rename spellings while the
  // live 26.2 names fell through to `generic`, which join-synth replays after
  // `entity`, so wire order between the two domains was lost.
  for (const name of ['sync_entity_position', 'entity_destroy']) {
    assert.equal(classifyPlay(name).domain, 'entity', name)
  }
  // Relative moves and rotations keep falling to `generic`: they are per-tick
  // deltas, and an entity slot holds the newest frame for its key, so promoting
  // them would replay the last delta and none of the ones it built on.
  for (const name of ['rel_entity_move', 'entity_move_look', 'entity_look']) {
    assert.equal(classifyPlay(name).domain, 'generic', name)
  }
})

test('join prefix is pinned in order and completes at chunk_batch_finished', () => {
  const cache = createStateCache()
  // Backend position is per-leg owned and dropped at capture; join-synth owns
  // the synthesized one. The rest of the join sequence pins verbatim.
  const warmNames = ['login', 'game_state_change', 'chunk_batch_start', 'map_chunk', 'chunk_batch_finished']
  for (const name of warmNames) cache.push('play', name, buf(name), { x: 0, z: 0 })
  cache.push('play', 'position', buf('position'), { teleportId: 9 })

  assert.deepEqual(cache.snapshot().prefix.map(f => f.name), warmNames)
  assert.equal(cache.warm, true)
  assert.equal(cache.stats().metrics.warmComplete, 1)

  // After warm, play frames leave the prefix and go to their domains.
  cache.push('play', 'block_update', buf('block_update'), { x: 1, z: 2 })
  assert.equal(cache.stats().sizes.prefix, warmNames.length)
  assert.deepEqual(cache.snapshot().blocks.map(f => f.name), ['block_update'])
})

test('warm chunk map_chunk is keyed and unload_chunk removes it', () => {
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('marker'))
  assert.equal(cache.warm, true)

  cache.push('play', 'map_chunk', buf('chunk-0-0'), { x: 0, z: 0 })
  cache.push('play', 'map_chunk', buf('chunk-1-0'), { x: 1, z: 0 })
  // same chunk again: latest wins, single entry
  cache.push('play', 'map_chunk', buf('chunk-0-0-v2'), { x: 0, z: 0 })
  assert.deepEqual(cache.snapshot().chunks.map(f => f.data.x), [1, 0])
  assert.equal(cache.snapshot().chunks[1].buffer.toString(), 'cache:chunk-0-0-v2')

  cache.push('play', 'unload_chunk', buf('unload'), { x: 1, z: 0 })
  assert.deepEqual(cache.snapshot().chunks.map(f => f.data.x), [0])
  assert.equal(cache.stats().sizes.chunks, 1)
  // The wire decodes unload_chunk as chunkX/chunkZ, not x/z. Keying only on
  // x/z made every live unload a silent no-op.
  cache.push('play', 'unload_chunk', buf('unload-decoded'), { chunkX: 0, chunkZ: 0 })
  assert.equal(cache.stats().sizes.chunks, 0)
})

test('bounded rings overflow honestly (counted eviction, FIFO); the entity bound counts entities', () => {
  const cache = createStateCache({ maxBlocks: 3, maxGeneric: 2, maxEntities: 2 })
  cache.push('play', 'chunk_batch_finished', buf('warm'))
  for (let i = 0; i < 5; i++) cache.push('play', 'block_update', buf(`b${i}`), { x: i, z: 0 })
  for (let i = 0; i < 4; i++) cache.push('play', 'sound_effect', buf(`g${i}`), {})
  for (let i = 0; i < 3; i++) cache.push('play', 'entity_metadata', buf(`e${i}`), { entityId: i })

  const snap = cache.snapshot()
  assert.deepEqual(snap.blocks.map(f => f.buffer.toString()), ['cache:b2', 'cache:b3', 'cache:b4'])
  assert.deepEqual(snap.generic.map(f => f.buffer.toString()), ['cache:g2', 'cache:g3'])
  assert.deepEqual(snap.entities.map(f => f.buffer.toString()), ['cache:e1', 'cache:e2'])

  const m = cache.stats().metrics.overflows
  assert.equal(m.block, 2)
  assert.equal(m.generic, 2)
  assert.equal(m.entity, 1)
})

// #1238: the view square is a value the client keeps, not an event in a FIFO ring.
//
// The frame the chunk relay trusts is the one that states the centre of the square a
// client judges every chunk by (#1040, #1127). It reached the cache as an ordinary
// generic frame, so 512 unrelated frames evicted it, and a replay of a body that had
// stopped moving stated no centre: the front leg then withholds no chunk, because a
// square it does not know is one it will not decide about (src/legs/live-front.js,
// chunkOutsideSquare). The slot is the answer: one value per player, like the game
// mode (#1213) and the health triple (#1217).
test('#1238 the view centre survives the generic ring, so a quiet body still replays its square', () => {
  const cache = createStateCache()
  cache.push('play', 'login', buf('login'))
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'update_view_position', buf('view-centre'), { chunkX: 3, chunkZ: 4 })

  // 512 is the ring's own default bound. The frame was pushed first, so the ordinary
  // traffic after it is what evicts it today.
  for (let i = 0; i < 512; i++) cache.push('play', 'sound_effect', buf('g' + i), {})

  // The ring's own counter, so what the ring did is shown rather than asserted. On the
  // parent tree the declaration is the frame that makes 513, so exactly one push overflows.
  assert.equal(cache.stats().metrics.overflows.generic, 0,
    'the square never entered the ring, so 512 ordinary frames do not turn it over')

  const snapshot = cache.snapshot()
  assert.deepEqual(
    snapshot.latest.filter(entry => entry.name === 'update_view_position').map(entry => entry.data),
    [{ chunkX: 3, chunkZ: 4 }],
    'the square is still in the cut after the ring turned over'
  )
  assert.deepEqual(
    snapshot.generic.filter(entry => entry.name === 'update_view_position'),
    [],
    'and it is not a generic frame that a later push can evict'
  )
  assert.equal(
    replayFrames(snapshot).filter(frame => frame.name === 'update_view_position').length,
    1,
    'so a replay of the quiet body still states the square'
  )
  assert.equal(classifyPlay('update_view_position').domain, 'latest',
    'the domain is what holds the square, not the ring')
})

test('the entity domain is bounded by maxEntities, not maxGeneric', () => {
  const cache = createStateCache({ maxEntities: 2, maxGeneric: 8 })
  cache.push('play', 'chunk_batch_finished', buf('warm'))
  for (let i = 0; i < 4; i++) cache.push('play', 'entity_metadata', buf(`e${i}`), { entityId: i })
  assert.deepEqual(cache.snapshot().entities.map(f => f.buffer.toString()), ['cache:e2', 'cache:e3'])
  assert.equal(cache.stats().metrics.overflows.entity, 2)
})

test('the entity domain keys metadata by index: a newer frame replaces only its index', () => {
  // #213: metadata is a map of indexes, so the last frame that wrote index 0
  // says nothing about index 1. Keying by arrival order made the two compete.
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'entity_metadata', buf('idx0-v1'), { entityId: 9, metadata: [{ key: 0, type: 'byte', value: 1 }] })
  cache.push('play', 'entity_metadata', buf('idx0-v2'), { entityId: 9, metadata: [{ key: 0, type: 'byte', value: 2 }] })
  cache.push('play', 'entity_metadata', buf('idx1'), { entityId: 9, metadata: [{ key: 1, type: 'int', value: 3 }] })

  assert.deepEqual(cache.snapshot().entities.map(f => f.buffer.toString()), ['cache:idx0-v2', 'cache:idx1'])
  assert.equal(cache.stats().sizes.entities, 1, 'one entity, not one frame')
  assert.equal(cache.stats().entitySlots, 2, 'one slot per metadata index')
})

test('one metadata frame carrying several indexes is one entry and several slots', () => {
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'entity_metadata', buf('two-indexes'), {
    entityId: 9,
    metadata: [{ key: 0, type: 'byte', value: 1 }, { key: 1, type: 'byte', value: 2 }]
  })

  // The frame replays once: the two indexes share the one buffer it arrived in.
  assert.deepEqual(cache.snapshot().entities.map(f => f.buffer.toString()), ['cache:two-indexes'])
  assert.equal(cache.stats().entitySlots, 2)
})

test('entity_effect keeps one slot per effect id', () => {
  // The frame adds one effect and removes none, so two effects are two slots and
  // a newer frame for one leaves the other alone.
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'entity_effect', buf('effect-1-v1'), { entityId: 9, effectId: 1 })
  cache.push('play', 'entity_effect', buf('effect-2'), { entityId: 9, effectId: 2 })
  cache.push('play', 'entity_effect', buf('effect-1-v2'), { entityId: 9, effectId: 1 })

  assert.deepEqual(cache.snapshot().entities.map(f => f.buffer.toString()), ['cache:effect-2', 'cache:effect-1-v2'])
  assert.equal(cache.stats().entitySlots, 2)
})

test('an entity frame without decoded data keeps one shared record', () => {
  // The id and the metadata index are decoded fields, not buffer offsets, so a
  // caller that passes no `data` gets one id-less record per frame name. The
  // header of state-cache.js says the entity domain needs `data`; this pins what
  // happens when it is missing.
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'spawn_entity', buf('spawn'), {})
  cache.push('play', 'entity_metadata', buf('meta-0'), {})
  cache.push('play', 'entity_metadata', buf('meta-1'), {})

  assert.deepEqual(cache.snapshot().entities.map(f => f.buffer.toString()), ['cache:spawn', 'cache:meta-1'])
  assert.equal(cache.stats().sizes.entities, 1)
})

test('the entity bound counts entities, so one chatty entity cannot evict another', () => {
  // The defect of #213: eight metadata frames for entity 9 filled the old
  // 2048-frame ring and took entity 9's own spawn with them.
  const cache = createStateCache({ maxEntities: 2 })
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'spawn_entity', buf('spawn-9'), { entityId: 9 })
  for (let index = 0; index < 8; index++) {
    cache.push('play', 'entity_metadata', buf(`meta-${index}`), { entityId: 9, metadata: [{ key: index, type: 'byte', value: index }] })
  }
  cache.push('play', 'spawn_entity', buf('spawn-10'), { entityId: 10 })

  const replay = cache.snapshot().entities.map(f => f.buffer.toString())
  assert.equal(replay.includes('cache:spawn-9'), true, 'the spawn survives its own entity metadata churn')
  assert.equal(cache.stats().sizes.entities, 2)
  assert.equal(cache.stats().metrics.overflows.entity, 0)
  assert.equal(cache.stats().metrics.overflows.entityDepth, 0)
})

test('an entity past its depth is dropped whole, never truncated', () => {
  // A head-truncated record replays the dropped index at the client default,
  // which is the defect. The whole entity goes instead.
  const cache = createStateCache({ maxEntitySlots: 3 })
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'spawn_entity', buf('spawn'), { entityId: 9 })
  for (let index = 0; index < 3; index++) {
    cache.push('play', 'entity_metadata', buf(`meta-${index}`), { entityId: 9, metadata: [{ key: index, type: 'byte', value: index }] })
  }

  assert.deepEqual(cache.snapshot().entities, [], 'the whole entity went, not its oldest slot')
  assert.equal(cache.stats().sizes.entities, 0)
  assert.equal(cache.stats().entitySlots, 0)
  assert.equal(cache.stats().metrics.overflows.entityDepth, 1)
})

test('a respawn and a play login flush the whole entity domain', () => {
  // #213: a respawn is ordinary play state and nothing else in the pipeline
  // sees it, so the hook is the cache's own and a caller cannot forget it.
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'spawn_entity', buf('overworld'), { entityId: 9 })
  cache.push('play', 'entity_metadata', buf('overworld-meta'), { entityId: 9, metadata: [{ key: 0, type: 'byte', value: 1 }] })
  assert.equal(cache.stats().sizes.entities, 1)

  cache.push('play', 'respawn', buf('respawn'), {})
  assert.deepEqual(cache.snapshot().entities, [], 'the new world has no entity id of the old one')
  assert.equal(cache.stats().metrics.entityFlushes, 1)

  // Nothing to flush is not a flush.
  cache.push('play', 'respawn', buf('respawn-2'), {})
  assert.equal(cache.stats().metrics.entityFlushes, 1)

  cache.push('play', 'spawn_entity', buf('next-session'), { entityId: 11 })
  cache.push('play', 'login', buf('login'), { entityId: 42 })
  assert.deepEqual(cache.snapshot().entities, [])
  assert.equal(cache.stats().metrics.entityFlushes, 2)

  // The explicit form answers the count it dropped.
  cache.push('play', 'spawn_entity', buf('again'), { entityId: 12 })
  assert.deepEqual(cache.flushEntities('stopped'), { flushed: 1, reason: 'stopped' })
  assert.equal(cache.stats().metrics.entityFlushes, 3)
})

test('a removal for a body the cache never held spends no entity and still replays', () => {
  // Every entity the join prefix spawned is in this position: the prefix replays
  // verbatim and the domain never saw the spawn. A record per such id would let a
  // busy world's removals evict the bodies that are still alive.
  const cache = createStateCache({ maxEntities: 16 })
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'spawn_entity', buf('spawn-9'), { entityId: 9 })
  for (let id = 100; id < 110; id++) {
    cache.push('play', 'entity_destroy', buf(`destroy-${id}`), { entityIds: [id] })
  }

  assert.equal(cache.stats().sizes.entities, 1, 'the live body is still the only entity')
  assert.equal(cache.stats().entityRemovals, 10, 'the removals wait without a record each')
  assert.equal(cache.stats().metrics.overflows.entity, 0, 'nothing was evicted for them')
  const replay = cache.snapshot().entities.map(f => f.buffer.toString())
  assert.equal(replay.includes('cache:spawn-9'), true)
  assert.equal(replay.includes('cache:destroy-100'), true)
})

test('a body the bounds dropped stays dropped until a spawn restarts it', () => {
  // Replaying metadata for a body with no spawn hands the client an entity it
  // cannot model, which is the defect #213 exists to fix (#218 measures it).
  const cache = createStateCache({ maxEntities: 1 })
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'spawn_entity', buf('spawn-9'), { entityId: 9 })
  cache.push('play', 'spawn_entity', buf('spawn-10'), { entityId: 10 }) // evicts 9
  assert.equal(cache.stats().metrics.overflows.entity, 1)

  cache.push('play', 'entity_metadata', buf('orphan'), { entityId: 9, metadata: [{ key: 0, type: 'byte', value: 1 }] })
  assert.equal(cache.stats().metrics.entitySuppressed, 1)
  assert.deepEqual(cache.snapshot().entities.map(f => f.name), ['spawn_entity'], 'no metadata without its spawn')

  // A spawn is what a body starts from, and `add_entity` is the same frame under
  // its pre-rename spelling.
  cache.push('play', 'add_entity', buf('add-9'), { entityId: 9 })
  cache.push('play', 'entity_metadata', buf('meta-9'), { entityId: 9, metadata: [{ key: 0, type: 'byte', value: 2 }] })
  assert.equal(cache.stats().metrics.entitySuppressed, 1)
  assert.deepEqual(cache.snapshot().entities.map(f => f.buffer.toString()), ['cache:add-9', 'cache:meta-9'])
})

test('the slot bound caps the domain as a number, not as a product', () => {
  // maxEntities x maxEntitySlots is the pathological product, so the domain also
  // bounds the slots it holds and evicts the least recently updated body.
  const cache = createStateCache({ maxEntities: 4, maxEntityFrames: 3 })
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  for (const id of [9, 10, 11, 12]) cache.push('play', 'spawn_entity', buf(`spawn-${id}`), { entityId: id })

  assert.equal(cache.stats().entitySlots, 3)
  assert.equal(cache.stats().sizes.entities, 3)
  assert.equal(cache.stats().metrics.overflows.entityFrames, 1)
  assert.equal(cache.stats().metrics.overflows.entity, 0, 'the count bound never fired')
  assert.deepEqual(
    cache.snapshot().entities.map(f => f.buffer.toString()),
    ['cache:spawn-10', 'cache:spawn-11', 'cache:spawn-12']
  )
})

test('restore keeps the dropped ids and the removals that have no record', () => {
  const cache = createStateCache({ maxEntities: 1 })
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'entity_destroy', buf('destroy-100'), { entityIds: [100] })
  cache.push('play', 'spawn_entity', buf('spawn-9'), { entityId: 9 })
  cache.push('play', 'spawn_entity', buf('spawn-10'), { entityId: 10 }) // evicts 9
  const before = cache.snapshot()
  assert.deepEqual(before.entityDropped, [9])
  assert.deepEqual(before.entities.map(f => f.buffer.toString()), ['cache:destroy-100', 'cache:spawn-10'])

  cache.reset()
  cache.restore(before)

  assert.deepEqual(cache.snapshot().entityDropped, [9], 'the suppression travels with the snapshot')
  assert.equal(cache.stats().sizes.entities, 1, 'the untracked removal creates no record')
  assert.equal(cache.stats().entityRemovals, 1)
  cache.push('play', 'entity_metadata', buf('orphan'), { entityId: 9, metadata: [{ key: 0, type: 'byte', value: 1 }] })
  assert.equal(cache.stats().metrics.entitySuppressed, 1)
  assert.deepEqual(cache.snapshot().entities.map(f => f.buffer.toString()), ['cache:destroy-100', 'cache:spawn-10'])
})

test('restore rebuilds the keyed entity map, slots and capture order intact', () => {
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'spawn_entity', buf('spawn'), { entityId: 9 })
  cache.push('play', 'entity_metadata', buf('meta-0'), { entityId: 9, metadata: [{ key: 0, type: 'byte', value: 1 }] })
  cache.push('play', 'entity_metadata', buf('meta-0-new'), { entityId: 9, metadata: [{ key: 0, type: 'byte', value: 2 }] })
  cache.push('play', 'entity_metadata', buf('meta-1'), { entityId: 9, metadata: [{ key: 1, type: 'int', value: 3 }] })
  const before = cache.snapshot()

  cache.reset()
  cache.restore(before)

  const names = () => cache.snapshot().entities.map(f => f.buffer.toString())
  assert.deepEqual(names(), ['cache:spawn', 'cache:meta-0-new', 'cache:meta-1'], 'capture order, superseded frame gone')
  assert.equal(cache.stats().sizes.entities, 1)
  assert.equal(cache.stats().entitySlots, 3)

  // The keying rule came back with the map: writing index 1 again replaces only
  // index 1.
  cache.push('play', 'entity_metadata', buf('meta-1-new'), { entityId: 9, metadata: [{ key: 1, type: 'int', value: 4 }] })
  assert.deepEqual(names(), ['cache:spawn', 'cache:meta-0-new', 'cache:meta-1-new'])
})

test('inventories keep the newest frame per windowId and bound the map', () => {
  const cache = createStateCache({ maxInventories: 2 })
  cache.push('play', 'chunk_batch_finished', buf('warm'))
  cache.push('play', 'window_items', buf('win0-v1'), { windowId: 0 })
  cache.push('play', 'set_slot', buf('win0-v2'), { windowId: 0, slot: 36 })
  cache.push('play', 'window_items', buf('win1'), { windowId: 1 })
  cache.push('play', 'window_items', buf('win9'), { windowId: 9 }) // evicts win0 (oldest insertion)

  // Evicted oldest-by-last-update; insertion order preserved for replay. The
  // evicted window takes its slot updates with it.
  const inv = cache.snapshot().inventories
  assert.equal(inv.length, 2)
  assert.deepEqual(inv.map(f => f.data.windowId), [1, 9])
  assert(inv.some(f => f.buffer.toString() === 'cache:win0-v2') === false)
  assert.equal(cache.stats().metrics.evictions.inventory, 1)
})

test('inventory replay keeps the full window frame and the slots changed after it', () => {
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'))
  cache.push('play', 'window_items', buf('win0-v1'), { windowId: 0 })
  cache.push('play', 'set_slot', buf('slot36'), { windowId: 0, slot: 36 })
  cache.push('play', 'set_slot', buf('slot40'), { windowId: 0, slot: 40 })

  let inv = cache.snapshot().inventories
  assert.deepEqual(inv.map(f => f.buffer.toString()), ['cache:win0-v1', 'cache:slot36', 'cache:slot40'])

  // A newer full window frame supersedes the earlier per-slot updates.
  cache.push('play', 'window_items', buf('win0-v2'), { windowId: 0 })
  cache.push('play', 'set_slot', buf('slot44'), { windowId: 0, slot: 44 })
  inv = cache.snapshot().inventories
  assert.deepEqual(inv.map(f => f.buffer.toString()), ['cache:win0-v2', 'cache:slot44'])
})

test('latest domain keeps one newest frame per volatile name', () => {
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'))
  cache.push('play', 'update_health', buf('hp20'), { health: 20 })
  cache.push('play', 'update_health', buf('hp17'), { health: 17 })
  cache.push('play', 'abilities', buf('ab1'), {})
  const latest = cache.snapshot().latest
  assert.equal(latest.length, 2)
  assert.equal(latest.find(f => f.name === 'update_health').buffer.toString(), 'cache:hp17')
  assert.equal(cache.stats().sizes.latest, 2)
})

// #1213: `latest` held one frame per name, and `game_state_change` is fourteen
// unrelated frames under that one name — a rain level, a chunk wait, a respawn
// screen, and the mode itself. So the newest of any of them evicted the mode the
// backend stated, and a claiming client landed in its default; a region change
// restated the mode, which is how the owner found it.
//
// The reason is the selector. 26.x spells it as a mapper, and the leg hands the
// cache the decoded name rather than the byte: `src/spike/scenario.js` reads the
// same field as `'level_chunks_load_start'`. So the three frames below are three
// reasons, and the two that are not the mode state nothing about it.
const CHUNK_WAIT = 'level_chunks_load_start' // reason 13, Paper's chunk-wait screen
const RESPAWN_SCREEN = 'immediate_respawn' // reason 11, the respawn screen
const MODE_CHANGED = 'change_game_mode' // reason 3, the game mode and nothing else
const ADVENTURE = 2
const SURVIVAL = 0

const modeFrames = cache => replayFrames(cache.snapshot())
  .filter(entry => entry.name === 'game_state_change')

// The mode a replay leaves a client in: the last mode statement in the stream the
// client reads. Reasons that are not the mode carry the mode field too, and the
// client ignores it, so a frame with any other reason never answers this.
const modeAReplayStates = cache => {
  const statements = modeFrames(cache).filter(entry => entry.data.reason === MODE_CHANGED)
  return statements.length === 0 ? null : statements.at(-1).data.gameMode
}

test('#1213 a chunk-wait frame does not evict the game mode a replay states, and keeps no slot of its own (#1218)', () => {
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'game_state_change', buf('adventure'), { reason: MODE_CHANGED, gameMode: ADVENTURE })
  // What the owner's lane sent after the mode, decoded from its own journal: the
  // chunk wait and the respawn screen, in that order.
  cache.push('play', 'game_state_change', buf('chunk-wait'), { reason: CHUNK_WAIT, gameMode: 0 })
  cache.push('play', 'game_state_change', buf('respawn-screen'), { reason: RESPAWN_SCREEN, gameMode: 0 })

  // The respawn screen is state: player.setShowDeathScreen(f == 0) is one boolean the
  // client keeps, so a replay may state it. The chunk wait is played, so it can neither
  // evict the mode nor replay at all (#1218). Both reasons are in the case, which is the
  // point: one must be present and the other must be absent.
  assert.deepEqual(
    modeFrames(cache).map(entry => entry.buffer.toString()),
    ['cache:adventure', 'cache:respawn-screen'],
    'the mode and the respawn screen replay, and the chunk wait keeps no slot'
  )
  assert.equal(modeAReplayStates(cache), ADVENTURE, 'and the replay still states adventure')
  assert.deepEqual(
    modeFrames(cache).map(entry => entry.data.reason).filter(reason => reason === CHUNK_WAIT),
    [],
    'and the played frame in this stream is absent from the replay by name, which is the half of #1218 a reader of this case should see without reading the table'
  )
})

test('#1213 the newest kept statement wins, whichever order the mode and the respawn screen arrive in, with the played frame between them (#1218)', () => {
  // The mode, then the respawn screen, with the chunk wait between them.
  //
  // #1218 moved this pair: the chunk wait keeps no slot, so the order of the mode and
  // the chunk wait is no longer a thing a replay can show, and a case that kept the two
  // would pass on an input that had stopped distinguishing anything. The mode and the
  // respawn screen are two reasons the client keeps, so their order still reaches the
  // client, and the chunk wait stays in the stream as the frame that must be absent.
  const after = createStateCache()
  after.push('play', 'chunk_batch_finished', buf('warm'), {})
  after.push('play', 'game_state_change', buf('adventure'), { reason: MODE_CHANGED, gameMode: ADVENTURE })
  after.push('play', 'game_state_change', buf('chunk-wait'), { reason: CHUNK_WAIT, gameMode: 0 })
  after.push('play', 'game_state_change', buf('respawn-screen'), { reason: RESPAWN_SCREEN, gameMode: 0 })

  assert.deepEqual(
    modeFrames(after).map(entry => entry.buffer.toString()),
    ['cache:adventure', 'cache:respawn-screen'],
    'capture order holds inside the domain: the mode replays where it was captured, and the played frame between them is gone'
  )
  assert.equal(modeAReplayStates(after), ADVENTURE, 'and the newest statement about the mode is still the mode')

  // The same two kept reasons the other way round: the frame captured last replays last.
  const before = createStateCache()
  before.push('play', 'chunk_batch_finished', buf('warm'), {})
  before.push('play', 'game_state_change', buf('respawn-screen'), { reason: RESPAWN_SCREEN, gameMode: 0 })
  before.push('play', 'game_state_change', buf('chunk-wait'), { reason: CHUNK_WAIT, gameMode: 0 })
  before.push('play', 'game_state_change', buf('adventure'), { reason: MODE_CHANGED, gameMode: ADVENTURE })

  assert.deepEqual(
    modeFrames(before).map(entry => entry.buffer.toString()),
    ['cache:respawn-screen', 'cache:adventure'],
    'the frame captured last replays last, and the order of the two kept reasons is what the client reads'
  )
  assert.equal(modeAReplayStates(before), ADVENTURE, 'so the newest mode wins over the kept reason that preceded it')

  // And one reason keeps one slot, which is the rule the domain keeps per key: a
  // second mode statement replaces the first rather than queueing behind it.
  const restated = createStateCache()
  restated.push('play', 'chunk_batch_finished', buf('warm'), {})
  restated.push('play', 'game_state_change', buf('survival'), { reason: MODE_CHANGED, gameMode: SURVIVAL })
  restated.push('play', 'game_state_change', buf('adventure'), { reason: MODE_CHANGED, gameMode: ADVENTURE })

  assert.deepEqual(
    modeFrames(restated).map(entry => entry.buffer.toString()),
    ['cache:adventure'],
    'one reason is one slot, and the slot is written rather than appended to'
  )
  assert.equal(modeAReplayStates(restated), ADVENTURE, 'the client reads one statement, and it is the newest')
})

test('snapshot exposes every domain and metrics count cached vs dropped', () => {
  const cache = createStateCache()
  const snapBefore = cache.snapshot()
  assert.deepEqual(
    Object.keys(snapBefore).sort(),
    // `viewRadius` is the ring's own square as a radius (#1132): the one number a replay
    // reconciles the client's square with, so it travels with the cut.
    ['blocks', 'chunkFrames', 'chunks', 'config', 'entities', 'entityDropped', 'frameSeq', 'generic', 'inventories', 'latest', 'prefix', 'viewRadius', 'warm'].sort()
  )
  cache.push('play', 'login', buf('login'))
  cache.push('play', 'keep_alive', buf('ka'))
  cache.push('play', 'player_chat', buf('chat'))
  const s = cache.stats()
  assert.equal(s.sizes.prefix, 1) // prefix got login; ka/chat dropped
  assert.deepEqual(cache.snapshot().prefix.map(f => f.name), ['login'])
  assert.equal(s.metrics.framesCached, 1)
  assert.equal(s.metrics.framesDropped, 2)
})

test('the cache counts the chunk frames it holds, in the prefix and in the chunk ring', () => {
  const cache = createStateCache()
  assert.equal(cache.stats().chunkFrames, 0, 'an empty cache holds no chunk')

  // Before warm every play frame joins the prefix, chunk frames included. A
  // client released on this cache still gets terrain, so the count is the chunk
  // data the cache holds, not the chunk ring's size (#87).
  cache.push('play', 'map_chunk', buf('c0'), { x: 0, z: 0 })
  assert.equal(cache.stats().chunkFrames, 1)
  assert.equal(cache.stats().sizes.chunks, 0, 'pre-warm chunks live in the prefix')

  cache.push('play', 'chunk_batch_finished', buf('marker'), {})
  cache.push('play', 'map_chunk', buf('c1'), { x: 1, z: 0 })
  assert.equal(cache.stats().chunkFrames, 2)
  assert.equal(cache.stats().sizes.chunks, 1, 'after warm they live in the chunk ring')

  // The count travels with the snapshot, so a restore puts it back, and a reset
  // starts the next session at zero.
  const snapshot = cache.snapshot()
  cache.reset()
  assert.equal(cache.stats().chunkFrames, 0)
  cache.restore(snapshot)
  assert.equal(cache.stats().chunkFrames, 2)

  // An unload is not chunk data: it removes terrain and never adds it.
  cache.push('play', 'unload_chunk', buf('u'), { chunkX: 0, chunkZ: 0 })
  assert.equal(cache.stats().chunkFrames, 2)
})

// #399: the arrival count answers "did the target ever send terrain", and that is
// the wrong question for a caller about to release a client. This is the other
// one: the chunk keys a replay would still hand over, folded from what the replay
// emits rather than counted as it arrives.
test('the cache reports the terrain a replay still delivers, not whatever arrived', () => {
  const cache = createStateCache()
  assert.equal(cache.stats().deliverableChunks, 0, 'an empty cache holds no terrain')

  // The join prefix replays verbatim in capture order, so the newest frame about a
  // chunk key is the one the client ends up with: a set and a later unload of the
  // same key cancel out, and the client is handed terrain it is then told to drop.
  cache.push('play', 'map_chunk', buf('c0'), { x: 0, z: 0 })
  assert.equal(cache.stats().deliverableChunks, 1, 'a chunk in the pre-warm prefix is terrain')
  cache.push('play', 'map_chunk', buf('c0-v2'), { x: 0, z: 0 })
  assert.equal(cache.stats().deliverableChunks, 1, 'two frames about one key are one chunk')
  cache.push('play', 'unload_chunk', buf('u0'), { chunkX: 0, chunkZ: 0 })
  assert.equal(cache.stats().deliverableChunks, 0, 'the unload took the terrain back')
  assert.equal(cache.stats().chunkFrames, 2, 'the arrival count cannot take a frame back')

  // A set again after the unload: the last word about the key decides.
  cache.push('play', 'map_chunk', buf('c0-again'), { x: 0, z: 0 })
  assert.equal(cache.stats().deliverableChunks, 1)

  // After warm the ring holds sets only, and it replays after the prefix, so its
  // keys are terrain whatever the prefix said.
  cache.push('play', 'chunk_batch_finished', buf('marker'), {})
  cache.push('play', 'map_chunk', buf('c1'), { x: 1, z: 0 })
  assert.equal(cache.stats().deliverableChunks, 2, 'one key from the prefix, one from the ring')
  cache.push('play', 'unload_chunk', buf('u1'), { chunkX: 1, chunkZ: 0 })
  assert.equal(cache.stats().deliverableChunks, 1, 'the ring dropped the key it held')
  assert.equal(cache.stats().chunkFrames, 4, 'and the arrivals still count every set')

  // A chunk the prefix holds survives an unload that arrives after warm: the
  // unload can only delete a ring key, and the prefix replays the set anyway. The
  // reading follows the replay, so it reports the chunk the client is really
  // handed, not the one the backend meant to drop. That stale replay is #463's,
  // and when it is fixed this body reads 0.
  cache.push('play', 'unload_chunk', buf('u0-again'), { chunkX: 0, chunkZ: 0 })
  assert.equal(cache.stats().deliverableChunks, 1, 'the prefix still replays it')
})

test('restore puts a snapshot back exactly, warm and sequence numbers included', () => {
  const cache = createStateCache()
  cache.push('play', 'login', buf('login'), { entityId: 42 })
  cache.push('play', 'chunk_batch_finished', buf('marker'), {})
  cache.push('play', 'block_update', buf('block'), { location: { x: 1, y: 0, z: 1 } })
  cache.push('play', 'window_items', buf('window'), { windowId: 0 })
  cache.push('play', 'set_slot', buf('slot'), { windowId: 0, slot: 40 })
  cache.push('play', 'update_health', buf('health'), { health: 20 })
  cache.push('play', 'sound_effect', buf('sound_effect'), { uuid: 'b1' })
  cache.push('play', 'map_chunk', buf('chunk'), { x: 0, z: 0 })
  cache.push('configuration', 'registry_data', buf('registry'), {})
  const before = cache.snapshot()
  const sizes = cache.stats().sizes

  cache.reset()
  assert.equal(cache.warm, false)
  cache.push('play', 'login', buf('other'), {})

  const outcome = cache.restore(before)
  assert.equal(outcome.restored, true)
  assert.equal(outcome.warm, true)
  assert.equal(cache.warm, true)
  assert.deepEqual(cache.stats().sizes, sizes)
  const after = cache.snapshot()
  assert.deepEqual(
    after.prefix.map(entry => entry.name),
    before.prefix.map(entry => entry.name)
  )
  assert.deepEqual(after.blocks.map(entry => entry.name), ['block_update'])
  assert.deepEqual(after.latest.map(entry => entry.name), ['update_health'])
  assert.deepEqual(after.generic.map(entry => entry.name), ['sound_effect'])
  assert.deepEqual(after.inventories.map(entry => entry.name), ['window_items', 'set_slot'])
  assert.deepEqual(after.chunks.map(entry => entry.data.x), [0])
  assert.deepEqual(after.config.map(entry => entry.name), ['registry_data'])
  assert.equal(cache.stats().metrics.restores, 1)
})

test('restore keeps the capture sequence, so a restored inventory replays in order', () => {
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('marker'), {})
  cache.push('play', 'window_items', buf('window'), { windowId: 0 })
  cache.push('play', 'set_slot', buf('slot'), { windowId: 0, slot: 40 })
  const snapshot = cache.snapshot()
  const baseSeq = snapshot.inventories[0].seq
  const slotSeq = snapshot.inventories[1].seq

  cache.restore(snapshot)
  const restored = cache.snapshot()
  assert.equal(restored.frameSeq >= slotSeq, true, 'frameSeq is raised past the snapshot')
  assert.equal(restored.inventories[0].seq, baseSeq)
  assert.equal(restored.inventories[1].seq, slotSeq)

  // A new frame after the restore is newer than everything restored.
  cache.push('play', 'set_slot', buf('slot-41'), { windowId: 0, slot: 41 })
  const newest = cache.snapshot().inventories.at(-1)
  assert.equal(newest.name, 'set_slot')
  assert.equal(newest.data.slot, 41)
  assert.equal(newest.seq > slotSeq, true)
})

test('restore rejects a value that is not a snapshot', () => {
  const cache = createStateCache()
  assert.throws(() => cache.restore(null), /snapshot/)
  assert.throws(() => cache.restore({ prefix: [] }), /snapshot\.config must be an array/)
})

// #1027: a frame family keyed by an id is not last-wins, and the cache's replay
// bound is a recency window: one slot per name in `latest`, one FIFO in
// `generic`. That is right only where a later frame supersedes the earlier one.
// `player_info` and `tracked_waypoint` are operations on a record the client
// keeps per id, so an `UPDATE` whose `ADD` the bound evicted is a disconnect for
// one family and a silently skipped body for the other.
//
// Both cases are red by construction: the ring is small enough that the add is
// evicted, and the assertion is on the stream the cache replays, not on a count.

const PUPPET = '73e0e19b-d4e4-4cc1-a553-a3952f0c1aed'
const WAYPOINT = '6f6a1d70-8d1e-4b0e-9a51-2f3f3dd0a1b2'

// A live session fills the generic ring with frames about nothing in particular,
// which is what evicted the add in the report.
function fillRing (cache, count = 4) {
  for (let i = 0; i < count; i++) cache.push('play', 'sound_effect', buf(`sound-${i}`), { soundId: 'minecraft:block.note_block.harp' })
}

test('#1027 a replay carries no player_info update with no add_player behind it', () => {
  const cache = createStateCache({ maxGeneric: 4 })
  cache.push('play', 'chunk_batch_finished', buf('marker'), {})
  cache.push('play', 'player_info', buf('add'), {
    action: { add_player: true },
    data: [{ uuid: PUPPET }]
  })
  // A live session runs long enough for the ring to drop the add, which is the
  // reported shape: the entry arrived at the join, and the update arrived an
  // hour later.
  fillRing(cache)
  cache.push('play', 'player_info', buf('update'), {
    action: { update_display_name: true },
    data: [{ uuid: PUPPET }]
  })

  // The shape the client builds from the replay, frame by frame: a uuid it was
  // told about, and every later operation on it.
  const announced = new Set()
  for (const entry of replayFrames(cache.snapshot())) {
    if (entry.name !== 'player_info') continue
    const adds = entry.data?.action?.add_player === true
    for (const player of entry.data?.data ?? []) {
      if (adds) {
        announced.add(player.uuid)
        continue
      }
      assert.equal(
        announced.has(player.uuid),
        true,
        `an update for ${player.uuid} with no ADD_PLAYER before it: the client ignores it and skips the body that follows`
      )
    }
  }
  // And the decision behind it: a spectator's player_info arrives as the frame
  // the proxy writes per attach (#614, #618), so the cached copy is not replayed
  // at all. A record per uuid would have to rebuild frames, because one frame
  // lists several players, and the payoff is a tab list line.
  assert.deepEqual(
    replayFrames(cache.snapshot()).filter(entry => entry.name === 'player_info'),
    [],
    'a replay carries no player_info: the proxy writes the puppet entry per attach'
  )
})

test('#1027 a replay carries no tracked_waypoint update with no track behind it', () => {
  const cache = createStateCache({ maxGeneric: 4 })
  cache.push('play', 'chunk_batch_finished', buf('marker'), {})
  cache.push('play', 'tracked_waypoint', buf('track'), {
    operation: 'track',
    waypoint: { hasUUID: true, uuid: WAYPOINT }
  })
  fillRing(cache)
  cache.push('play', 'tracked_waypoint', buf('update'), {
    operation: 'update',
    waypoint: { hasUUID: true, uuid: WAYPOINT }
  })

  const tracked = new Set()
  for (const entry of replayFrames(cache.snapshot())) {
    if (entry.name !== 'tracked_waypoint') continue
    const id = entry.data?.waypoint?.uuid ?? entry.data?.waypoint?.id ?? null
    if (entry.data?.operation === 'track') {
      tracked.add(id)
      continue
    }
    if (entry.data?.operation !== 'update') continue
    assert.equal(
      tracked.has(id),
      true,
      `an update for waypoint ${id} with no track before it: the client reads an empty map and disconnects`
    )
  }
  // The decision: a session has no waypoints at all. Not replayed, because the
  // window lost the track, and not relayed live either, because a client that
  // joins mid-session missed the track the same way.
  assert.deepEqual(
    replayFrames(cache.snapshot()).filter(entry => entry.name === 'tracked_waypoint'),
    [],
    'a replay carries no waypoint: a locator bar is a nicety, a crash is not'
  )
  assert.equal(mayCrossToFront('play', 'tracked_waypoint'), false, 'and no live update reaches a client that missed the track')
})

// #1028: the same class, three families further on. `boss_bar`, `teams` and
// `scoreboard_objective` are keyed by an id and carry an operation, and all
// three were replayed from the generic ring, so a replay could hand a client an
// operation whose record the ring had evicted.
//
// The property is #1027's: a replay carries no operation whose record it does
// not also carry. Two of the three keep it by never replaying the family, and
// the client tolerates the half pair for exactly those two — a team or an
// objective it does not have is a warning and a return, or a silent no-op — so
// they still cross live. `boss_bar` does not: the overlay dereferences the bar
// the update names, so a live update is as fatal as a replayed one and the
// family is blocked.
//
// Each case is red by construction the way #1027's are: the add goes in, the
// ring is filled until the add is evicted, the operation goes in, and the
// assertion is on the frames the cache replays.

const BOSS_BAR = 'a4b1c9d2-0f3e-4a55-9b21-7c8d9e0f1a2b'
const TEAM = 'blue'
const OBJECTIVE = 'kills'

test('#1028 a replay carries no boss_bar, so no operation arrives without its add', () => {
  const cache = createStateCache({ maxGeneric: 4 })
  cache.push('play', 'chunk_batch_finished', buf('marker'), {})
  cache.push('play', 'boss_bar', buf('add'), { entityUUID: BOSS_BAR, action: 0 })
  fillRing(cache)
  // The update the report carried: a name change for a bar whose add the ring
  // had already evicted.
  cache.push('play', 'boss_bar', buf('update_name'), { entityUUID: BOSS_BAR, action: 3 })

  // The fixture is the reported shape, not a guess at it: the ring that held
  // the add no longer does when the operation arrives.
  assert.equal(
    cache.snapshot().generic.some(entry => entry.buffer.toString() === 'cache:add'),
    false,
    'the ring lost the boss bar add before the operation arrived'
  )
  // The decision: no boss bar at all, so an operation cannot arrive without the
  // add it mutates. Not replayed, because the ring lost the add, and not
  // relayed live either, because the client attaches after the puppet joined
  // and missed the add the same way.
  assert.deepEqual(
    replayFrames(cache.snapshot()).filter(entry => entry.name === 'boss_bar'),
    [],
    'a replay carries no boss bar: a bar is a nicety, a crash is not'
  )
  assert.equal(mayCrossToFront('play', 'boss_bar'), false, 'and no live operation reaches a client that missed the add')
  // The spelling the fakes use is the same state, so it takes the same decision.
  assert.equal(mayCrossToFront('play', 'bossbar'), false, 'the fixture spelling is blocked beside it')
})

test('#1028 a replay carries no team, and a live change still crosses', () => {
  const cache = createStateCache({ maxGeneric: 4 })
  cache.push('play', 'chunk_batch_finished', buf('marker'), {})
  cache.push('play', 'teams', buf('add'), { team: TEAM, mode: 'add' })
  fillRing(cache)
  cache.push('play', 'teams', buf('change'), { team: TEAM, mode: 'change' })

  assert.equal(
    cache.snapshot().generic.some(entry => entry.buffer.toString() === 'cache:add'),
    false,
    'the ring lost the team add before the change arrived'
  )
  // The decision: the replay carries none, and the live frame still crosses,
  // because the client logs an unknown team and returns before it dereferences
  // (ClientPacketListener, "Received packet for unknown team").
  assert.deepEqual(
    replayFrames(cache.snapshot()).filter(entry => entry.name === 'teams'),
    [],
    'a replay carries no team: the ring lost the add it would have to carry first'
  )
  assert.equal(mayCrossToFront('play', 'teams'), true, 'a live team frame still crosses: the client tolerates one it does not have')
})

test('#1028 a replay carries no objective, and a live change still crosses', () => {
  const cache = createStateCache({ maxGeneric: 4 })
  cache.push('play', 'chunk_batch_finished', buf('marker'), {})
  cache.push('play', 'scoreboard_objective', buf('add'), { name: OBJECTIVE, action: 0 })
  fillRing(cache)
  cache.push('play', 'scoreboard_objective', buf('change'), { name: OBJECTIVE, action: 2 })

  assert.equal(
    cache.snapshot().generic.some(entry => entry.buffer.toString() === 'cache:add'),
    false,
    'the ring lost the objective add before the change arrived'
  )
  // The decision: the replay carries none, and the live frame still crosses,
  // because the client resolves the objective and wraps its work in a null
  // check with no else, so an update it cannot resolve is a silent no-op.
  assert.deepEqual(
    replayFrames(cache.snapshot()).filter(entry => entry.name === 'scoreboard_objective'),
    [],
    'a replay carries no objective: the ring lost the add it would have to carry first'
  )
  assert.equal(mayCrossToFront('play', 'scoreboard_objective'), true, 'a live objective frame still crosses: the client tolerates one it does not have')
})

test('#1027 a latest name carries no operation selector and no UUID, checked against the frame table', () => {
  // The property the cache relies on, as a check rather than a comment. A name
  // the frame table gives an operation selector to is a family the client keeps
  // per id, so it may sit in neither `LATEST_FRAMES` nor an undeclared recency
  // replay.
  const protocol = JSON.parse(fs.readFileSync(
    new URL('../../vendor/minecraft-data-26.2/data/pc/26.2/protocol.json', import.meta.url)
  ))
  const names = Object.values(protocol.play.toClient.types.packet[1][0].type[1].mappings)
  const selectorsOf = name => {
    const layout = protocol.play.toClient.types[`packet_${name}`]
    if (!Array.isArray(layout?.[1])) return []
    return layout[1]
      .filter(field => OPERATION_SELECTORS.has(field.name))
      .map(field => field.name)
  }

  const selectored = []
  for (const name of names) {
    const selectors = selectorsOf(name)
    if (selectors.length === 0) continue
    selectored.push(name)
    assert.equal(KEYED_OPERATION_FRAMES.has(name), true, `${name} carries an operation selector and is undeclared`)
    const row = KEYED_OPERATION_FRAMES.get(name)
    assert.equal(selectors.includes(row.operation), true, `${name} declares ${row.operation}, the table has ${selectors.join(', ')}`)
  }
  // And the other direction, on `LATEST_FRAMES` itself: a name that selects an
  // operation is a family, so it may not be a value a later frame replaces.
  // The selector is a detector for the family, not a verdict on the frame: two of
  // the declarations above are whole values a later frame does supersede, and
  // they sit in the generic ring rather than here.
  //
  // A frame that names a UUID is the other way a record is keyed, and it is
  // checked too, because the selector is a spelling a protocol bump can change
  // and a key is not. What neither check sees is a key nested inside a container,
  // which is why the declaration above stays the place a new family is argued.
  const keyFieldsOf = name => {
    const layout = protocol.play.toClient.types[`packet_${name}`]
    if (!Array.isArray(layout?.[1])) return []
    return layout[1]
      .filter(field => field.type === 'UUID' || (Array.isArray(field.type) && field.type[0] === 'UUID'))
      .map(field => field.name)
  }
  for (const name of LATEST_FRAMES) {
    if (!names.includes(name)) continue // a legacy spelling the fakes still send
    assert.deepEqual(selectorsOf(name), [], `${name} is in the latest domain and selects an operation`)
    assert.deepEqual(keyFieldsOf(name), [], `${name} is in the latest domain and names a UUID`)
  }
  assert.deepEqual([...KEYED_OPERATION_FRAMES.keys()].sort(), selectored.sort(),
    'every declared name is a frame the table still carries a selector for')

  // Each disposition is what the cache and the policy actually do, so a
  // declaration cannot describe a behaviour nobody implements. The reason is
  // read here too, because a row without one is a disposition nobody argued for.
  for (const [name, row] of KEYED_OPERATION_FRAMES) {
    const policy = clientboundPolicy('play', name)
    assert.equal(typeof row.reason === 'string' && row.reason.length > 0, true, `${name} declares a disposition with no reason`)
    if (row.disposition === 'live-only') {
      assert.equal(policy.decision, DECISION.LIVE_ONLY, `${name} is declared live-only and its decision is ${policy.decision}`)
      assert.equal(policy.cache, false, `${name} is declared live-only and is cached`)
      assert.equal(policy.replay, false, `${name} is declared live-only and is replayed`)
      assert.equal(policy.relay, true, `${name} still crosses live`)
      assert.equal(classifyPlay(name).domain, 'drop', `${name} is declared live-only and is filed`)
      assert.equal(NOT_REPLAYABLE.has(name), true, `${name} is declared live-only and may be replayed by join-synth`)
      continue
    }
    if (row.disposition === 'blocked') {
      assert.equal(policy.decision, DECISION.BLOCK, `${name} is declared blocked and its decision is ${policy.decision}`)
      assert.equal(policy.cache, false, `${name} is declared blocked and is cached`)
      assert.equal(policy.replay, false, `${name} is declared blocked and is replayed`)
      assert.equal(mayCrossToFront('play', name), false, `${name} is declared blocked and crosses`)
      assert.equal(NOT_REPLAYABLE.has(name), true, `${name} is declared blocked and may be replayed by join-synth`)
      continue
    }
    assert.equal(row.disposition, 'replayed-from-recency', `${name} declares a disposition this test does not know`)
    assert.equal(policy.cache, true, `${name} is declared replayed and is not cached`)
    assert.equal(policy.replay, true, `${name} is declared replayed and is not replayed`)
  }
})

// #1213: the `latest` domain holds two kinds of name, and the declaration says
// which kind each one is — either the name is one value per player, or it carries
// a family and a selector field tells the family apart. A name on neither side is
// in no domain, and the audit above cannot see that: it reads the set, and the set
// is derived from the two declarations.
//
// So the split is what a new name is asked, and these cases are the answer a name
// has to give. The last of them is why `food` and `entity_event` left the set in
// this ticket: a name the cache cannot file here has no slot, so no case could hold
// its claim, and the entry was a declaration of a behaviour nobody implements.
test('#1213 every latest name is declared one value per player or selectored', () => {
  const whole = [...LATEST_ONE_PER_PLAYER.keys()]
  const selectored = [...LATEST_SELECTORS.keys()]

  assert.deepEqual(whole.filter(name => selectored.includes(name)), [], 'no name is on both sides')
  assert.deepEqual(
    [...LATEST_FRAMES].sort(),
    [...whole, ...selectored].sort(),
    'the domain holds the two declarations and nothing else'
  )

  for (const [name, row] of [...LATEST_ONE_PER_PLAYER, ...LATEST_SELECTORS]) {
    assert.equal(typeof row.reason === 'string' && row.reason.length > 0, true, `${name} is declared with no reason`)
    // A name the policy files anywhere else holds no slot here, so a case could
    // not hold its claim either.
    assert.equal(
      classifyPlay(name).domain,
      'latest',
      `${name} is declared here and the policy files it in ${classifyPlay(name).domain}`
    )
  }
})

test('#1213 a selector names a value space the frame table carries', () => {
  const protocol = JSON.parse(fs.readFileSync(
    new URL('../../vendor/minecraft-data-26.2/data/pc/26.2/protocol.json', import.meta.url)
  ))
  for (const [name, row] of LATEST_SELECTORS) {
    const layout = protocol.play.toClient.types[`packet_${name}`]
    assert.equal(Array.isArray(layout) && layout[0] === 'container', true, `${name} is a frame the table carries as a container`)
    const fields = layout[1].map(field => field?.name)
    assert.equal(fields.includes(row.select), true, `${name} selects on ${row.select}, and the table carries ${fields.join(', ')}`)
    // And the selector is a value space, not a number that changes with every
    // frame. The selector row in src/core/state-cache.js says what the float beside
    // a reason carries and why keying on it would split one state into as many
    // slots as a backend sends frames; this check is the shape of the field.
    const declared = layout[1].find(entry => entry?.name === row.select)
    assert.equal(
      Array.isArray(declared?.type) && declared.type[0] === 'mapper',
      true,
      `${name} selects on ${row.select}, which the table states as ${JSON.stringify(declared?.type)} rather than a mapper`
    )
  }
  // The 26.1 half of the same claim is held by test/core/spectator-mode.test.js,
  // which reads the reason mapper and the frame's field list from both versions.
})

test('#1213 a name that is one value per player holds one slot, and it is the newest frame', () => {
  for (const name of LATEST_ONE_PER_PLAYER.keys()) {
    const cache = createStateCache()
    cache.push('play', 'chunk_batch_finished', buf('warm'), {})
    cache.push('play', name, buf(`${name}:older`), { settled: 'older' })
    cache.push('play', name, buf(`${name}:newer`), { settled: 'newer' })

    assert.deepEqual(
      cache.snapshot().latest.filter(entry => entry.name === name).map(entry => entry.buffer.toString()),
      [`cache:${name}:newer`],
      `${name} keeps one slot, and the frame in it is the newest`
    )
    assert.equal(cache.stats().sizes.latest, 1, `${name} spends one slot and no more`)
  }
})

test('#1213 a selectored name holds one slot per selector value, bounded per name', () => {
  const cache = createStateCache({ maxLatestSlots: 3 })
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'abilities', buf('abilities'), {})
  // Reasons the client keeps as state, so the case does not bless replayed
  // one-shots: whether a reason that is an event (win_game, the elder effect, the
  // arrow-hit sound) belongs in a state domain at all is its own question, and the
  // ticket that asks it is #1218.
  for (const reason of ['start_raining', 'stop_raining', 'rain_level_change', 'thunder_level_change']) {
    cache.push('play', 'game_state_change', buf(reason), { reason, gameMode: 0 })
  }

  const held = cache.snapshot().latest
  assert.deepEqual(
    held.filter(entry => entry.name === 'game_state_change').map(entry => entry.data.reason),
    ['stop_raining', 'rain_level_change', 'thunder_level_change'],
    'four reasons at a cap of three: the least recently written reason goes'
  )
  // The bound is per name, which is the property the whole shape rests on: a
  // backend that invents reasons cannot evict the abilities a replay needs.
  assert.equal(held.some(entry => entry.name === 'abilities'), true, 'a reason stream spends only the slots its own name holds')
  assert.equal(cache.stats().metrics.evictions.latest, 1, 'and the drop is counted')
  assert.equal(cache.stats().sizes.latest, 4, 'the size is the frames the domain holds, not the names it holds them under')
})

test('#1218 a frame with no reason keeps no slot: a frame this cache cannot name is not a value the client keeps', () => {
  // #1213 gave these two frames one shared slot, because a selector field that is
  // missing looked like an entity frame with no metadata index. It is not the same
  // shape: that frame names an index and carries no metadata, so the index is what it
  // is about. This frame carries no reason at all, so nothing here says whether the
  // client keeps it or plays it, and the fail-closed answer is that a replay does not
  // state what it cannot read.
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'game_state_change', buf('unnamed-1'), {})
  cache.push('play', 'game_state_change', buf('unnamed-2'), { gameMode: 1 })

  assert.deepEqual(
    modeFrames(cache).map(entry => entry.buffer.toString()),
    [],
    'neither frame keeps a slot, and the shared slot they used to hold is gone'
  )
  assert.equal(cache.stats().metrics.framesDropped, 2, 'both refusals are in the cache\u0027s dropped total, so neither frame is lost in silence')
})

test('#1213 the order a name without a selector replays in is the one it had before', () => {
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'update_health', buf('hp-20'), { health: 20 })
  cache.push('play', 'abilities', buf('abilities'), {})
  cache.push('play', 'update_health', buf('hp-17'), { health: 17 })

  // The domain replayed its keys in write order before #1213, and a key's write is
  // its newest frame. Ordering by the capture sequence each slot carries is that
  // order, so no replay a client depended on moved.
  assert.deepEqual(
    cache.snapshot().latest.map(entry => entry.buffer.toString()),
    ['cache:abilities', 'cache:hp-17'],
    'update_health was written last, so it replays last, exactly as it did before'
  )
})

test('#1213 a restore puts every kept reason back in its own slot, and no played reason back at all (#1218)', () => {
  // Every claim and every transfer round-trips through snapshot() and restore()
  // (src/core/transfer.js), and the write that used to key by name alone is
  // exactly where two reasons would silently merge. So the restore path is a
  // case, not a comment.
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'game_state_change', buf('adventure'), { reason: MODE_CHANGED, gameMode: ADVENTURE })
  cache.push('play', 'game_state_change', buf('chunk-wait'), { reason: CHUNK_WAIT, gameMode: 0 })
  cache.push('play', 'game_state_change', buf('respawn-screen'), { reason: RESPAWN_SCREEN, gameMode: 0 })
  cache.push('play', 'update_health', buf('hp'), { health: 20 })
  const before = cache.snapshot()

  cache.reset()
  assert.deepEqual(cache.snapshot().latest, [], 'a reset releases the domain')
  cache.restore(before)

  const after = cache.snapshot()
  // Two reasons the client keeps, so the round trip still has two slots to prove, and
  // the chunk wait between them as the frame that must not come back (#1218).
  assert.deepEqual(
    after.latest.map(entry => entry.buffer.toString()),
    ['cache:adventure', 'cache:respawn-screen', 'cache:hp'],
    'both kept reasons come back in their own slots, in capture order, beside the value another name holds, and the played reason does not'
  )
  assert.deepEqual(
    modeFrames(cache).map(entry => entry.buffer.toString()),
    ['cache:adventure', 'cache:respawn-screen'],
    'and the replay states the two kept reasons it stated before the round trip'
  )
  assert.equal(modeAReplayStates(cache), ADVENTURE, 'which is still adventure')
})

test('#1213 the default slot bound clears every kept reason the protocol table names (#1218)', () => {
  // The bound is a number, so something reads it: every reason the mapper names is
  // offered, and no kept reason is ever evicted at the default. A protocol bump fails in
  // the declaration case below, which asks the mapper for a row per reason; this case
  // asks the different question of whether the bound can bite a kept reason at all.
  const protocol = JSON.parse(fs.readFileSync(
    new URL('../../vendor/minecraft-data-26.2/data/pc/26.2/protocol.json', import.meta.url)
  ))
  const layout = protocol.play.toClient.types.packet_game_state_change[1]
  const reasons = Object.values(layout.find(field => field?.name === 'reason').type[1].mappings)
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  for (const reason of reasons) cache.push('play', 'game_state_change', buf(reason), { reason, gameMode: 0 })

  assert.equal(cache.stats().metrics.evictions.latest, 0, 'the default bound clears every reason the table names, so no statement of any of them is dropped')
  assert.equal(cache.stats().sizes.latest, KEPT_REASONS.length, 'and the slots are the reasons the client keeps, which is the set the table declares (#1218)')
  assert.deepEqual(
    replayedReasons(cache).sort(),
    [...KEPT_REASONS].sort(),
    'every kept reason is in the replay and every played one is not, so a bound that dropped a kept reason fails here rather than in a lane'
  )
})

// #1218: `game_state_change` reasons split in two, and #1213 keyed the name by the
// reason without asking which. A reason that states a value belongs in the domain. A
// reason the client only plays does not: a slot holds it, and a later attach is handed
// an event that already happened. `GAME_STATE_REASONS` is the declaration. The cases
// below hold the table as a whole, and the last one holds it to the protocol mapper.
const KEPT_REASONS = [...GAME_STATE_REASONS]
  .filter(([, row]) => row.disposition === GAME_STATE_DISPOSITION.KEPT)
  .map(([reason]) => reason)
const PLAYED_REASONS = [...GAME_STATE_REASONS]
  .filter(([, row]) => row.disposition === GAME_STATE_DISPOSITION.PLAYED)
  .map(([reason]) => reason)

const replayedReasons = cache => modeFrames(cache).map(entry => entry.data.reason ?? null)

test('#1218 every played reason keeps no slot, and every kept reason still replays', () => {
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  for (const reason of GAME_STATE_REASONS.keys()) {
    cache.push('play', 'game_state_change', buf(reason), { reason, gameMode: 0 })
  }

  assert.deepEqual(
    replayedReasons(cache).sort(),
    [...KEPT_REASONS].sort(),
    'the replay carries the reasons the client keeps and none of the reasons it plays'
  )
  assert.equal(cache.stats().metrics.framesDropped, PLAYED_REASONS.length, 'each refusal is in the dropped total, so a played reason that vanished by accident is not mistaken for one the table refused')
  assert.deepEqual(
    modeFrames(cache).map(entry => entry.data.reason).filter(reason => reason === 'win_game'),
    [],
    'and the title is the frame the ticket was filed for: a later attach is not told it won'
  )
})

test('#1218 a stream that won and then states the mode replays the mode and no title', () => {
  // Both halves in one stream, which is the shape the ticket asks for: a played reason
  // that would have replayed and a kept reason beside it that must still replay.
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'game_state_change', buf('win'), { reason: 'win_game', gameMode: 0 })
  cache.push('play', 'game_state_change', buf('adventure'), { reason: MODE_CHANGED, gameMode: ADVENTURE })

  assert.deepEqual(
    modeFrames(cache).map(entry => entry.buffer.toString()),
    ['cache:adventure'],
    'the replay states the mode and carries no win title'
  )
  assert.equal(modeAReplayStates(cache), ADVENTURE, 'and the mode it states is the one the backend stated')
})

test('#1218 a reason the table does not name keeps no slot, and a kept reason beside it still does', () => {
  // The row the ticket cares most about, and the one a case has never failed on: a
  // protocol bump adds a reason this tree has not read. The default is fail closed, so
  // the new reason cannot start replaying, and the state reasons beside it do not stop.
  const cache = createStateCache()
  cache.push('play', 'chunk_batch_finished', buf('warm'), {})
  cache.push('play', 'game_state_change', buf('adventure'), { reason: MODE_CHANGED, gameMode: ADVENTURE })
  cache.push('play', 'game_state_change', buf('a-reason-26-2-does-not-name'), { reason: 'a_reason_26_2_does_not_name', gameMode: 0 })
  cache.push('play', 'game_state_change', buf('a-byte-past-the-mapper'), { reason: 14, gameMode: 0 })
  cache.push('play', 'game_state_change', buf('a-frame-with-no-reason'), {})

  assert.deepEqual(
    replayedReasons(cache),
    [MODE_CHANGED],
    'an unnamed reason, a byte past the mapper, and a frame with no reason at all keep no slot'
  )
  assert.equal(cache.stats().metrics.framesDropped, 3, 'and each refusal is in the dropped total rather than lost in silence')
})

test('#1218 the declaration is the protocol table: one row per reason, the mapper\'s own byte, both spellings', () => {
  const protocol = JSON.parse(fs.readFileSync(
    new URL('../../vendor/minecraft-data-26.2/data/pc/26.2/protocol.json', import.meta.url)
  ))
  const layout = protocol.play.toClient.types.packet_game_state_change[1]
  const mapper = layout.find(field => field?.name === 'reason').type[1]
  const named = Object.entries(mapper.mappings)

  assert.equal(GAME_STATE_REASONS.size, named.length, 'one row per reason the mapper names, so a bump that adds a reason adds a row or fails here')
  assert.equal(LATEST_SELECTORS.has(REASON_KEYED_FRAME), true, 'the table is about the name the selector declaration keys, so the guard in push cannot go quiet because that row moved')
  for (const [byte, reason] of named) {
    const row = GAME_STATE_REASONS.get(reason)
    assert.notEqual(row, undefined, `${reason} has a row`)
    assert.equal(row.byte, Number(byte), `${reason} carries the mapper's byte, ${byte}`)
    assert.equal(
      gameStateReasonKept(reason),
      row.disposition === GAME_STATE_DISPOSITION.KEPT,
      `${reason} answers what its row declares`
    )
    assert.equal(
      gameStateReasonKept(Number(byte)),
      gameStateReasonKept(reason),
      `${reason} is one reason under its byte too, which is the spelling a fixture and the core's own spectator frame hand`
    )
  }
  // The dispositions themselves, pinned as literals. Every other assertion in these
  // cases derives its expectation from the declaration, so a flipped row would pass
  // them: this is the one place a row's answer is written twice, and the second writing
  // is the case that fails when the first moves.
  assert.deepEqual(
    KEPT_REASONS,
    ['start_raining', 'stop_raining', 'change_game_mode', 'rain_level_change', 'thunder_level_change', 'immediate_respawn', 'limited_crafting'],
    'the kept rows, in the order the table declares them'
  )
  assert.deepEqual(
    PLAYED_REASONS,
    ['no_respawn_block_available', 'win_game', 'demo_event', 'play_arrow_hit_sound', 'puffer_fish_sting', 'guardian_elder_effect', 'level_chunks_load_start'],
    'the played rows, which are the events a later attach must not be shown'
  )
  // The core writes its own mode frame with the byte, not the name
  // (src/core/spectator-mode.js, GAME_MODE_CHANGE_REASON), so the mode answers kept
  // under 3 as under `change_game_mode`. A played reason answers the same way round.
  assert.equal(gameStateReasonKept(3), true, 'the mode is state under the byte the core writes')
  assert.equal(gameStateReasonKept(9), false, 'the sting is played under its byte')
})

test('#1218 a snapshot cannot put a played reason back', () => {
  // Every claim and every transfer round-trips through snapshot() and restore(), so the
  // refusal has to hold on the way in as well as on the way out.
  const cache = createStateCache()
  const snapshot = cache.snapshot()
  snapshot.warm = true
  snapshot.latest = [
    { name: 'game_state_change', buffer: buf('win'), data: { reason: 'win_game', gameMode: 0 }, seq: 1 },
    { name: 'game_state_change', buffer: buf('adventure'), data: { reason: MODE_CHANGED, gameMode: ADVENTURE }, seq: 2 },
    { name: 'game_state_change', buffer: buf('sting'), data: { reason: 9, gameMode: 0 }, seq: 3 }
  ]

  cache.restore(snapshot)

  assert.deepEqual(
    modeFrames(cache).map(entry => entry.buffer.toString()),
    ['cache:adventure'],
    'a restore keeps the reasons the table files as state and refuses the ones it files as played, as push does'
  )
  assert.equal(modeAReplayStates(cache), ADVENTURE, 'so the mode comes back and no title does')
})


// #1233: the class, not the examples. #1213 and #1217 each found one frame by hand that
// states one value per player and sat in the 512-frame generic ring, where any traffic
// evicts it: `game_state_change`'s reason, then `update_health`. Two hand-found instances
// of one defect is a guard missing, so this file walks the frame table for candidates
// instead of remembering them.
//
// The rule is stated once, in the note over GENERIC_FRAMES (src/core/state-cache.js), and
// this file is the walk that computes it: a cacheable frame `classifyPlay` files in
// `generic`, with no UUID, no operation selector and no inline container in its own field
// list. A field's named type is not resolved there, which is why `respawn` is flagged.
//
// The declaration is a candidate detector and not a verdict: every flagged frame carries a
// row, GENERIC_FRAMES for the ring being the right home or GENERIC_CANDIDATES for the
// frames that state a value and need a slot (#1236). A protocol bump, a new latest row, or
// a deleted candidate row moves the flagged set and fails below.
const PLAY_PROTOCOL = JSON.parse(fs.readFileSync(
  new URL('../../vendor/minecraft-data-26.2/data/pc/26.2/protocol.json', import.meta.url)
))
const PLAY_NAMES = Object.values(PLAY_PROTOCOL.play.toClient.types.packet[1][0].type[1].mappings)

// The decoded fields of one play frame. A frame whose type is a named container
// (`spawn_position` is `RespawnData`) is resolved one level, and a frame the table spells
// no payload for answers null. Both are read as "no field this rule can object to", and
// the rows for `custom_report_details` and `server_links` say so.
function playFields (name) {
  const layout = PLAY_PROTOCOL.play.toClient.types['packet_' + name]
  const type = typeof layout === 'string' ? PLAY_PROTOCOL.types[layout] : layout
  if (Array.isArray(type) && type[0] === 'container' && Array.isArray(type[1])) return type[1]
  return null
}

// Whether a field's type holds a container, at any depth. A named type (`SpawnInfo`,
// `Slot`, `Particle`) is not walked: the rule reads the frame's own spelling.
function carriesContainer (type) {
  if (!Array.isArray(type)) return false
  const [kind, body] = type
  if (kind === 'container') return true
  if (kind === 'array' || kind === 'topBitSetTerminatedArray') return carriesContainer(body?.type)
  if (kind === 'option') return carriesContainer(body)
  if (kind === 'switch') {
    return Object.values(body?.fields ?? {}).concat([body?.default]).some(carriesContainer)
  }
  return false
}

// The rule's shape test alone, with no policy or domain in it, so the worked example
// below can be asked about a frame the latest domain holds today.
function flatShape (name) {
  const fields = playFields(name) ?? []
  const keyed = fields.some(field => field.type === 'UUID' || (Array.isArray(field.type) && field.type[0] === 'UUID'))
  const selectored = fields.some(field => OPERATION_SELECTORS.has(field.name))
  return !keyed && !selectored && !fields.some(field => carriesContainer(field.type))
}

const flatFrames = PLAY_NAMES.filter(name =>
  clientboundPolicy('play', name).cache && classifyPlay(name).domain === 'generic' && flatShape(name)
).sort()

const declaredFlat = () => [...GENERIC_FRAMES.keys(), ...GENERIC_CANDIDATES.keys()]

test('#1233 every flat frame the cache files in generic has a declared reason, and no row outlives its frame', () => {
  assert.ok(flatFrames.length > 40, 'the walk found the flat frames the rule flags: ' + flatFrames.length)
  assert.deepEqual([...GENERIC_FRAMES.keys()].filter(name => GENERIC_CANDIDATES.has(name)), [],
    'no frame is both a ring frame and a candidate: the two answers are one each')

  const undeclared = flatFrames.filter(name => !declaredFlat().includes(name))
  assert.deepEqual(undeclared, [],
    'the 26.2 play table has ' + undeclared.map(name => 'packet_' + name).join(', ') +
      ' cacheable, flat, and filed in generic by classifyPlay, and no row says why: add a ' +
      'GENERIC_FRAMES row with the reason the ring is the right home, or a GENERIC_CANDIDATES ' +
      'row with the ticket that gives the frame a slot')

  // The other direction, so a row cannot outlive the frame it excuses: a candidate whose
  // slot landed leaves `generic` and fails here until its row leaves too.
  const stale = declaredFlat().filter(name => !flatFrames.includes(name))
  assert.deepEqual(stale, [],
    'src/core/state-cache.js declares ' + stale.join(', ') + ' and the rule no longer flags ' +
      (stale.length === 1 ? 'it' : 'them') + ': move ' + (stale.length === 1 ? 'the row' : 'the rows') +
      ' to the declaration the frame is filed under now, or delete ' +
      (stale.length === 1 ? 'it' : 'them') + ' with the domain that replaced it')
})

test('#1233 a candidate names the ticket that decides its slot, and every row states its reason', () => {
  for (const [name, row] of GENERIC_FRAMES) {
    assert.equal(typeof row.reason === 'string' && row.reason.length > 0, true,
      name + ' is declared a ring frame and states no reason')
    assert.equal(row.ticket, undefined, name + ' is a ring frame and names a ticket, so it is a candidate')
  }
  for (const [name, row] of GENERIC_CANDIDATES) {
    assert.equal(typeof row.reason === 'string' && row.reason.length > 0, true,
      name + ' is declared a candidate and states no reason')
    assert.equal(Number.isInteger(row.ticket), true,
      name + ' is a candidate and names no ticket, so nothing owns its slot')
  }
})

test('#1233 the rule flags the frame #1217 was filed for, and the note names a frame it misses', () => {
  // The worked example, as a fixture: `update_health` is three scalars, so the rule flags
  // its shape. The case above is what fails when its latest row moves; this one holds the
  // detector itself, so a scan that stopped reading the table fails here rather than
  // passing on an empty list. Removing the row from LATEST_ONE_PER_PLAYER is the manual
  // reproduction, and it fails above naming packet_update_health.
  assert.equal(flatShape('update_health'), true,
    'packet_update_health is three scalars, and the rule flags that shape')
  assert.equal(classifyPlay('update_health').domain, 'latest',
    'and #1217 is why the frame itself is not flagged')

  // The acceptance's last line, held here rather than trusted to prose: `update_time` is
  // one clock per player, and the rule misses it only because each `clockUpdates` entry is
  // a container inside an array.
  assert.equal(classifyPlay('update_time').domain, 'generic', 'update_time is filed in generic')
  assert.equal(flatShape('update_time'), false,
    'and the rule misses it, which the note on GENERIC_FRAMES says')
  const clocks = playFields('update_time').find(field => field.name === 'clockUpdates')
  assert.equal(carriesContainer(clocks?.type), true,
    'the miss is the container inside the array, which is the reading the note names')
  assert.deepEqual(
    clocks.type[1].type[1].map(field => field.name),
    ['id', 'totalTicks', 'partialTick', 'rate'],
    'and each entry is one clock for a player, which is the value a slot would hold')

  // The other limit the note states: two frames carry no payload in the 26.2 table, so the
  // rule reads no field for them. A bump that adds one moves this list and the note.
  const payloadless = PLAY_NAMES.filter(name => clientboundPolicy('play', name).cache && playFields(name) === null).sort()
  assert.deepEqual(payloadless, ['custom_report_details', 'server_links'],
    'the cacheable frames the 26.2 table spells no payload for, which are the rows that cannot be acquitted by shape')
})
