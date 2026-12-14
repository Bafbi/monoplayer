// Bug-replay corpus: cache ownership and replay ordering cases at the pure core
// rung. The contract in test/tooling/bug-replay-corpus.test.js holds the index
// to the tree.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createStateCache } from '../../src/core/state-cache.js'
import { replayFrames } from '../../src/core/join-synth.js'
import { clientboundPolicy, DECISION } from '../../src/core/clientbound-policy.js'

const frameBuffer = label => Buffer.from(`cache:${label}`)

function warmCache (cache) {
  cache.push('play', 'chunk_batch_finished', frameBuffer('warm'), {})
  return cache
}

function replayNamed (cache, name) {
  return replayFrames(cache.snapshot()).filter(frame => frame.name === name)
}

test('#1221 a game mode statement survives a later chunk-wait statement', () => {
  const cache = warmCache(createStateCache())
  cache.push('play', 'game_state_change', frameBuffer('mode'), { reason: 'change_game_mode', gameMode: 2 })
  cache.push('play', 'game_state_change', frameBuffer('chunk-wait'), { reason: 'level_chunks_load_start', gameMode: 0 })

  const mode = replayNamed(cache, 'game_state_change').filter(frame =>
    frame.data?.reason === 'change_game_mode')
  assert.equal(mode.length, 1, 'the game mode statement is still in the replay')
  assert.equal(mode[0].data.gameMode, 2, 'and it is the mode the backend stated')
})

test('#1234 the health triple survives a generic ring overflow', () => {
  const cache = warmCache(createStateCache({ maxGeneric: 1 }))
  cache.push('play', 'update_health', frameBuffer('health'), { health: 18, food: 20, saturation: 5 })
  cache.push('play', 'sound_effect', frameBuffer('generic-1'), {})
  cache.push('play', 'sound_effect', frameBuffer('generic-2'), {})

  const replayed = replayNamed(cache, 'update_health')
  assert.equal(replayed.length, 1, 'a generic ring overflow does not evict the health frame from the replay')
  assert.equal(replayed[0].buffer.toString(), 'cache:health', 'and the replay carries the health frame the backend stated')
})

test('#1230 a played game-state event is not replayed, and the kept mode replays', () => {
  const cache = warmCache(createStateCache())
  cache.push('play', 'game_state_change', frameBuffer('mode'), { reason: 'change_game_mode', gameMode: 2 })
  cache.push('play', 'game_state_change', frameBuffer('win'), { reason: 'win_game', gameMode: 0 })

  const replayed = replayNamed(cache, 'game_state_change')
  assert.deepEqual(replayed.map(frame => frame.buffer.toString()), ['cache:mode'],
    'the kept mode replays and the played win_game event does not')
})

test('#1028 a replay carries no boss bar operation without its add', () => {
  const cache = warmCache(createStateCache({ maxGeneric: 4 }))
  cache.push('play', 'boss_bar', frameBuffer('add'), { entityUUID: 'bar-1', action: 0 })
  for (let index = 0; index < 5; index++) {
    cache.push('play', 'sound_effect', frameBuffer(`generic-${index}`), {})
  }
  cache.push('play', 'boss_bar', frameBuffer('update'), { entityUUID: 'bar-1', action: 3 })

  assert.equal(clientboundPolicy('play', 'boss_bar').decision, DECISION.BLOCK,
    'boss_bar is blocked because a live update can crash the overlay')
  assert.equal(replayNamed(cache, 'boss_bar').length, 0,
    'no boss bar reaches a replay, so no update arrives without its add')
})

test('#1096 a replay withholds a chunk batch start that no finish closes', () => {
  const cache = createStateCache()
  cache.push('play', 'login', Buffer.from('login'), { entityId: 42 })
  cache.push('play', 'chunk_batch_start', Buffer.from('start'), {})
  cache.push('play', 'map_chunk', Buffer.from('chunk'), { x: 0, z: 0 })
  cache.forceWarm()
  cache.push('play', 'update_health', Buffer.from('health'), { health: 20 })

  const names = replayFrames(cache.snapshot()).map(frame => frame.name)
  assert.equal(names.includes('chunk_batch_start'), false,
    'a batch start with no finish after it is withheld from the replay')
  assert.equal(names.includes('map_chunk'), true, 'the terrain still replays')
})
