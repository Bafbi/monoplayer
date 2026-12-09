// Clientbound policy: every protocol frame is classified, and connection
// control never crosses to the front.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

import {
  CHAT_FRAMES,
  chatRelayAllowed,
  DECISION,
  clientboundPolicy,
  mayCrossToFront,
  CONTROL_FRAMES,
  RESOURCE_PACK_FRAMES,
  NOT_REPLAYABLE
} from '../../src/core/clientbound-policy.js'

const protocol = JSON.parse(fs.readFileSync(
  new URL('../../vendor/minecraft-data-26.2/data/pc/26.2/protocol.json', import.meta.url)
))

const names = state =>
  Object.values(protocol[state].toClient.types.packet[1][0].type[1].mappings)

test('every 26.2 clientbound frame is classified (protocol bump guard)', () => {
  for (const state of ['play', 'configuration']) {
    for (const name of names(state)) {
      const policy = clientboundPolicy(state, name)
      assert.equal(policy.unknown, false, `${state}/${name} is unclassified`)
    }
  }
})

test('connection-control frames are blocked, uncached, and unreplayable', () => {
  const blocked = [
    ['play', 'transfer'],
    ['play', 'start_configuration'],
    ['play', 'kick_disconnect'],
    ['play', 'cookie_request'],
    ['play', 'store_cookie'],
    ['play', 'hide_message'],
    ['configuration', 'transfer'],
    ['configuration', 'disconnect'],
    ['configuration', 'cookie_request'],
    ['configuration', 'store_cookie']
  ]
  for (const [state, name] of blocked) {
    const policy = clientboundPolicy(state, name)
    assert.equal(policy.decision, DECISION.BLOCK, `${state}/${name}`)
    assert.equal(policy.cache, false, `${state}/${name} cache`)
    assert.equal(policy.relay, false, `${state}/${name} relay`)
    assert.equal(policy.replay, false, `${state}/${name} replay`)
    assert.equal(mayCrossToFront(state, name), false, `${state}/${name} cross`)
  }
})

test('control dialogs relay but are never cached or replayed (#16)', () => {
  const dialogs = [
    ['play', 'show_dialog'],
    ['play', 'clear_dialog'],
    ['configuration', 'show_dialog'],
    ['configuration', 'clear_dialog'],
    ['configuration', 'code_of_conduct']
  ]
  for (const [state, name] of dialogs) {
    const policy = clientboundPolicy(state, name)
    assert.equal(policy.decision, DECISION.CONTROL, `${state}/${name}`)
    assert.equal(policy.relay, true, `${state}/${name} relay`)
    assert.equal(policy.cache, false, `${state}/${name} cache`)
    assert.equal(policy.replay, false, `${state}/${name} replay`)
    assert.equal(policy.unknown, false, `${state}/${name} is a classified frame`)
    assert.equal(mayCrossToFront(state, name), true, `${state}/${name} cross`)
    // One copy lives in the pending holder, so a replay would deliver a stale
    // dialog beside it.
    assert.equal(NOT_REPLAYABLE.has(name), true, `${state}/${name} is never replayed`)
    assert.equal(CONTROL_FRAMES.has(name), true, `${state}/${name} is a control frame`)
  }
  // Control dialogs are not chat: a chat mode has no say about them.
  assert.equal(mayCrossToFront('play', 'show_dialog', { chat: 'off' }), true)
})

// #98: the pack is the human's answer, so it is control in both states and in
// neither cache. Ordinary state would put a play-state pack in the 512-entry
// generic ring, where a live session evicts it about 90 seconds in.
test('the resource pack is control in both states, never cached or replayed', () => {
  for (const state of ['play', 'configuration']) {
    for (const name of ['add_resource_pack', 'remove_resource_pack']) {
      const policy = clientboundPolicy(state, name)
      assert.equal(policy.decision, DECISION.CONTROL, `${state}/${name}`)
      assert.equal(policy.relay, true, `${state}/${name} relay`)
      assert.equal(policy.cache, false, `${state}/${name} cache`)
      assert.equal(policy.replay, false, `${state}/${name} replay`)
      assert.equal(policy.unknown, false, `${state}/${name} classified`)
      assert.equal(NOT_REPLAYABLE.has(name), true, `${state}/${name} never replayed`)
      assert.equal(mayCrossToFront(state, name), true, `${state}/${name} crosses to the human`)
      assert.equal(RESOURCE_PACK_FRAMES.has(name), true, `${state}/${name} in the pack set`)
    }
  }
})

test('the chat mode decides which chat frames cross', () => {
  // Three modes, one decision function, so the router and the front-leg
  // backstop cannot disagree (#19).
  for (const name of CHAT_FRAMES) {
    assert.equal(chatRelayAllowed(name, 'full'), true, `full ${name}`)
    assert.equal(chatRelayAllowed(name, 'off'), false, `off ${name}`)
  }
  // #97: the commands mode relays clientbound exactly as read-only does.
  for (const name of ['system_chat', 'profileless_chat']) {
    assert.equal(chatRelayAllowed(name, 'commands'), true, `commands ${name}`)
  }
  assert.equal(chatRelayAllowed('player_chat', 'commands'), false)
  assert.equal(mayCrossToFront('play', 'player_chat', { chat: 'commands' }), false)
  assert.equal(mayCrossToFront('play', 'system_chat', { chat: 'commands' }), true)
  assert.equal(chatRelayAllowed('system_chat', 'read-only'), true)
  assert.equal(chatRelayAllowed('profileless_chat', 'read-only'), true)
  assert.equal(chatRelayAllowed('player_chat', 'read-only'), false)
  // Not a chat frame: the mode has no say.
  assert.equal(chatRelayAllowed('map_chunk', 'off'), true)
  assert.equal(chatRelayAllowed('player_chat', 'unknown-mode'), false, 'fails closed on the signed frame')
})

test('the last-write gate applies the chat mode when it is given one', () => {
  assert.equal(mayCrossToFront('play', 'player_chat'), true, 'structural answer without a mode')
  assert.equal(mayCrossToFront('play', 'player_chat', { chat: 'full' }), true)
  assert.equal(mayCrossToFront('play', 'player_chat', { chat: 'read-only' }), false)
  assert.equal(mayCrossToFront('play', 'system_chat', { chat: 'off' }), false)
  assert.equal(mayCrossToFront('play', 'system_chat', { chat: 'read-only' }), true)
  // Blocked frames stay blocked whatever the mode says.
  assert.equal(mayCrossToFront('play', 'hide_message', { chat: 'full' }), false)
  // The mode only speaks about play state.
  assert.equal(mayCrossToFront('configuration', 'registry_data', { chat: 'off' }), true)
})

test('live-only frames relay but never cache or replay', () => {
  // `player_info` is the one that is not chat: it is here because a record per
  // player uuid it cannot replay is not worth the state (#1027).
  for (const name of ['system_chat', 'profileless_chat', 'player_chat', 'ping_response', 'nbt_query_response', 'player_info']) {
    const policy = clientboundPolicy('play', name)
    assert.equal(policy.decision, DECISION.LIVE_ONLY, name)
    assert.equal(policy.relay, true, name)
    assert.equal(policy.cache, false, name)
    assert.equal(mayCrossToFront('play', name), true, `${name} cross`)
    assert.equal(policy.replay, false, name)
  }
})

// #1027: the two families of #1027 are held to the cache's own declaration in
// test/core/state-cache.test.js (KEYED_OPERATION_FRAMES), which derives the
// decision, the cache, the replay and the live crossing from each row. What is
// here is the one thing that declaration does not say: a decision that looks like
// chat is not chat, so a chat mode has no say over it.
test('#1027 the chat mode has no say over player_info, which is live-only for its own reason', () => {
  assert.equal(clientboundPolicy('play', 'player_info').decision, DECISION.LIVE_ONLY)
  assert.equal(CHAT_FRAMES.has('player_info'), false)
  assert.equal(mayCrossToFront('play', 'player_info', { chat: 'off' }), true, 'player_info is not chat')
})

// #1028: the other three families of the same class — an id and an operation on
// a record the client keeps. The disposition and its reason live in the cache's
// declaration (KEYED_OPERATION_FRAMES, src/core/state-cache.js), and the audit
// there reads the decision back from it. What is here is the difference between
// them: `boss_bar` is the family the client disconnects on, so it takes no live
// frame either, and the two the client tolerates still cross live.
test('#1028 the id-keyed families the replay withholds still cross live, except the one that disconnects', () => {
  // The overlay dereferences the bar the frame mutates
  // (BossHealthOverlay.updateName), so an update with no add behind it ends the
  // session whether it arrives live or in a replay.
  assert.equal(clientboundPolicy('play', 'boss_bar').decision, DECISION.BLOCK)
  assert.equal(clientboundPolicy('play', 'bossbar').decision, DECISION.BLOCK, 'the spelling the fakes use is the same state')
  for (const name of ['boss_bar', 'bossbar']) {
    assert.equal(mayCrossToFront('play', name), false, name)
    assert.equal(mayCrossToFront('play', name, { chat: 'full' }), false, `${name} is not chat`)
  }

  // A team or an objective the client does not have is tolerated: the one is a
  // logged warning and a return, the other a silent no-op. So the live frame
  // crosses and only the replay is refused, which costs the nametags and
  // colours of a team created before the attach, and the sidebar of such an
  // objective.
  for (const name of ['teams', 'scoreboard_objective']) {
    const policy = clientboundPolicy('play', name)
    assert.equal(policy.decision, DECISION.LIVE_ONLY, name)
    assert.equal(policy.relay, true, name)
    assert.equal(policy.cache, false, name)
    assert.equal(policy.replay, false, name)
    assert.equal(mayCrossToFront('play', name, { chat: 'off' }), true, `${name} still crosses: it is not chat`)
    assert.equal(NOT_REPLAYABLE.has(name), true, `${name} is never replayed`)
  }
})

test('login is cache-only and per-leg frames never cross', () => {
  assert.equal(clientboundPolicy('play', 'login').decision, DECISION.CACHE_ONLY)
  assert.equal(clientboundPolicy('play', 'login').relay, false)
  assert.equal(clientboundPolicy('play', 'login').replay, true)
  for (const name of ['keep_alive', 'position', 'ping', 'bundle_delimiter']) {
    assert.equal(clientboundPolicy('play', name).decision, DECISION.PER_LEG, name)
  }
  assert.equal(clientboundPolicy('configuration', 'keep_alive').decision, DECISION.PER_LEG)
  assert.equal(clientboundPolicy('configuration', 'ping').decision, DECISION.PER_LEG)
})

// #1135: the live half of #1096. The start is the client's loading screen, and only
// the finish leaves it. A replay holds the whole stream, so it can keep a start beside
// the finish it has; the live relay holds one frame at a time, so it never states one.
test('#1135 chunk_batch_start is cached for the replay and never relayed live', () => {
  const policy = clientboundPolicy('play', 'chunk_batch_start')
  assert.equal(policy.decision, DECISION.CACHE_ONLY)
  assert.equal(policy.cache, true, 'the cache keeps it, so #1096 decides the replay')
  assert.equal(policy.replay, true)
  assert.equal(policy.relay, false, 'a client already in play is never handed the screen')
  assert.equal(NOT_REPLAYABLE.has('chunk_batch_start'), false,
    '#1096 withholds an unclosed start in the replay, so the frame is not refused outright')
  assert.equal(clientboundPolicy('play', 'chunk_batch_finished').relay, true,
    'the finish that closes a batch still crosses live')
})

test('ordinary state frames cache and relay', () => {
  for (const name of ['map_chunk', 'block_change', 'update_health', 'window_items', 'sound_effect']) {
    const policy = clientboundPolicy('play', name)
    assert.equal(policy.decision, DECISION.STATE, name)
    assert.equal(policy.cache, true, name)
    assert.equal(policy.relay, true, name)
    assert.equal(policy.replay, true, name)
  }
})

test('unknown names and unknown states fail closed', () => {
  for (const [state, name] of [['play', 'made_up_frame'], ['configuration', 'made_up_frame'], ['login', 'success']]) {
    const policy = clientboundPolicy(state, name)
    assert.equal(policy.decision, DECISION.BLOCK)
    assert.equal(policy.unknown, true)
    assert.equal(policy.cache, false)
    assert.equal(policy.relay, false)
    assert.equal(policy.replay, false)
  }
})

test('the never-replay set is exactly what the policy refuses to replay', () => {
  // One side is the vendored protocol, the other is the table. Testing the set
  // against the same sets it is built from proved nothing: a name deleted from
  // the spread, or a replayable name added to it, used to pass. Two sources make
  // either direction of drift fail.
  //
  // `pong` is not a clientbound name in 26.1 or 26.2, so this loop drops it.
  // test/core/join-synth.test.js asserts it through LEG_OWNED, which spreads
  // this set.
  for (const state of ['play', 'configuration']) {
    for (const name of names(state)) {
      assert.equal(
        NOT_REPLAYABLE.has(name),
        clientboundPolicy(state, name).replay === false,
        `${state}/${name}`
      )
    }
  }
})
