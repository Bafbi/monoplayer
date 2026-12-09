// Scripted fake backend serving a one-chunk flat world. It speaks 26.1 by
// default; a rung that needs 26.2 (#258's picker, whose configuration baseline
// only exists at 26.2) passes `version` and `chunks: 'empty'`.
//
// Shared by the frozen protocol spike and the product offline loopback rung
// (`src/ladder/loopback.js`). Changes here affect both; run `mise run spike`
// and `mise run loopback` after editing.
//
// On playerJoin it sends a minimal but valid join sequence:
//   login (entityId 42) -> game_state_change 13 -> position 0.5/1.62/0.5 ->
//   chunk_batch_start -> map_chunk (0,0) -> chunk_batch_finished
// A caller that states a square (`viewCentre`) also writes `update_view_position`
// between the position and the first chunk.
// It records serverbound position, block_dig, block_place, chat, dialog, and
// code-of-conduct packets, and exposes sendBlockChange, sendChunk, sendPosition,
// sendWindowItems, sendSetSlot, sendEquipmentBundle, sendShowDialog, and a
// `codeOfConduct` option for scenario mutations. With `codeOfConduct` on, the
// gate goes out in the configuration phase and `finish_configuration` waits for
// the accept, the way a server with `enable-code-of-conduct` behaves (#21).
import mc from 'minecraft-protocol'
import prismarineChunk from 'prismarine-chunk'
import minecraftData from 'minecraft-data'
import nbt from 'prismarine-nbt'
import { decodeBrand } from '../core/client-settings.js'

const VERSION = '26.1'

// One chunk mode out of the three spellings the option accepts, so the factory
// and the join path cannot disagree about what `true` means. A mode this file
// does not implement is refused at construction rather than served as nothing.
function chunkModeOf (chunks) {
  const mode = chunks === true ? 'full' : (chunks === false ? 'none' : chunks)
  if (mode !== 'full' && mode !== 'empty' && mode !== 'none') {
    throw new TypeError("chunks must be 'full', 'empty', 'none', true or false, got " + JSON.stringify(chunks))
  }
  return mode
}

// The gate text a server with `enable-code-of-conduct` sends. The frame's body
// is one string; the client shows it and answers with an empty packet.
const CODE_OF_CONDUCT_TEXT = 'monoplayer loopback code of conduct'

// Vanilla player-inventory window (window id 0): 5 crafting/armor slots, 27
// main slots, 9 hotbar slots, 4 armor slots, and the offhand. The join frame
// fills every slot so a later full frame can prove it replaced the base.
const INVENTORY_SLOTS = 46
const JOIN_SENTINEL_SLOT = 9

// 26.1 Slot shape from minecraft-data: an empty slot carries itemCount 0 only.
// A present item also needs the component counts and arrays the codec reads.
export function emptySlot () {
  return { itemCount: 0 }
}

export function itemStack (itemId, itemCount = 1) {
  return {
    itemId,
    itemCount,
    addedComponentCount: 0,
    removedComponentCount: 0,
    components: [],
    removeComponents: []
  }
}

// `viewDistance` overrides the cap the fake backend advertises in its play
// login. The loopback picks a value the protocol library never sends by
// default, so a puppet that kept the library's own value fails the check.
//
// `codeOfConduct` makes this server behave like one with
// `enable-code-of-conduct`: it sends the gate in the configuration phase and
// withholds `finish_configuration` until the puppet answers it (#21). Off by
// default, so the spike and the other rungs keep the configuration sequence the
// library writes.
//
// A real backend states the square of chunks a client keeps with an
// `update_view_position` in its join sequence, and a client judges every later
// chunk frame by the last square it was told: a chunk outside it is answered with
// "Ignoring chunk since it's not in the view range" and stored nowhere (#1014,
// #1040). The radius of that square is the play login's own view distance, which
// this fake always states, so a centre is the whole of the declaration and a rung
// that wants a narrower square than the login's cap narrows it with a frame of
// its own.
//
// A replayed attach restates the centre to the chunk its own pose stands in
// (`declareViewSquare` in src/core/join-synth.js, #1040), because a session
// outlives the backend that stated a centre. So state the chunk the pose below is
// in, and a rung that replays reads the same square the fake declared.
//
// Off by default, so the frozen spike keeps the join sequence it froze: the
// declaration is one more frame in the join prefix, and every assertion that
// reads the prefix moves with it.
//
// `chunks` has three modes. 'full' (the default, and what `true` means) sends
// one flat chunk in a batch. 'empty' sends the batch's start and finish with no
// chunk between them: a world with no terrain that still warms a cache, which is
// what a 26.2 fake can back. `false` sends nothing at all, which makes this
// server behave like a body that never sends terrain: the join still
// completes, and no chunk batch or chunk frame follows. Off-line transfers cannot
// produce that from a real server on demand, and it is the case #87 needs: a
// client released on such a cache lands in an empty world.
export async function createFakeBackend ({
  port = 0,
  logStream = process.stdout,
  viewDistance = null,
  // #1126: the square of chunks this body stands in, as its chunk centre, which
  // must be the chunk the join pose is in. A rung that states one makes the leg's
  // view_range rule observable, because a client judges every chunk frame by the
  // last square it was told (#1014, #1040). A rung that states none states a body
  // whose square no client can place, and the leg then decides nothing about its
  // chunks. The radius is `viewDistance`, below.
  viewCentre = null,
  codeOfConduct = false,
  // 'full' (the default, and what `true` means) sends one flat chunk in a batch.
  // 'empty' sends the batch's start and finish with no chunk in it: a world with
  // no terrain that still warms a cache, and needs no chunk codec. `false` sends
  // nothing at all, which is the terrain-free body #87 needs.
  chunks = true,
  // #258: the protocol the fake speaks. 26.1 by default, because the frozen
  // spike and every rig that predates the picker run there. A 26.2 fake cannot
  // serve terrain through prismarine-chunk, so it pairs with `chunks: 'empty'`.
  version = VERSION,
  // #258: the pose the join lands the client at. A rung that has to prove WHICH
  // body a client landed in gives each body its own, so the position the client
  // received is the body's and not a default two bodies share.
  spawn = null
} = {}) {
  if (typeof version !== 'string' || version.length === 0) {
    throw new TypeError('version must be a protocol version string')
  }
  // #1126: a centre is two chunk coordinates, and a frame written from anything else
  // is a frame no client can place. Refused here rather than served, which is the rule
  // `chunks` and `version` follow.
  if (viewCentre !== null &&
    (!Number.isInteger(viewCentre?.chunkX) || !Number.isInteger(viewCentre?.chunkZ))) {
    throw new TypeError('viewCentre must be null or { chunkX, chunkZ } as integers')
  }
  const mcData = minecraftData(version)
  // prismarine-chunk has no 26.2 implementation, so a 26.2 fake cannot build a
  // flat chunk. It refuses `chunks: true` rather than serving a world it cannot
  // serialize, and `chunks: 'empty'` is the mode it can back.
  const Chunk = chunkModeOf(chunks) === 'full' ? prismarineChunk(version) : null
  const grassState = mcData.blocksByName.grass_block.defaultState
  const stoneState = mcData.blocksByName.stone.defaultState

  const received = {
    logins: 0,
    positions: [], // serverbound position packets
    digs: [],
    places: [],
    chats: [],
    chatCommands: [],
    chatAcks: [],
    chatSessionUpdates: [],
    messageAcknowledgements: [], // the client acks its own chat stream (#19)
    teleportConfirms: [],
    keepAlives: [],
    chunkBatchAcks: [],
    cookieResponses: [],
    resourcePackResponses: [],
    pongs: [],
    // #16: the human's dialog answers, forwarded by the proxy as the puppet's.
    customClickActions: [], // { id, nbt }
    // #21: gate answers. A configuration-phase frame, so the listener lives on
    // the connection, not on playerJoin.
    codeOfConductAccepts: 0,
    codeOfConductSends: 0,
    // #17/#18: what the server knows about the client's own identity.
    customPayloads: [], // { channel, data, brand }
    settings: [] // Client Information frames, in arrival order
  }

  const log = (event, fields = {}) => {
    if (logStream) logStream.write(JSON.stringify({ t: new Date().toISOString(), event, ...fields }) + '\n')
  }

  const server = mc.createServer({
    host: '127.0.0.1',
    port,
    'online-mode': false,
    version
  })

  let teleportSeq = 0
  const join = {
    position: { x: 0.5, y: 1.62, z: 0.5, yaw: 0, pitch: 0, ...(spawn ?? {}) },
    blockChange: null,
    // The view distance this server advertises in its play login, i.e. the cap
    // the puppet must request (#18).
    viewDistance: Number.isInteger(viewDistance) ? viewDistance : mcData.loginPacket.viewDistance
  }

  function makeFlatChunk () {
    const chunk = new Chunk({ minY: -64, worldHeight: 384 })
    // grass at y=0 for the whole 16x16 column
    for (let x = 0; x < 16; x++) {
      for (let z = 0; z < 16; z++) {
        chunk.setBlockStateId({ x, y: 0, z }, grassState)
      }
    }
    // full sky light for every block, like a flat world
    for (let y = chunk.minY; y < chunk.minY + chunk.worldHeight; y++) {
      for (let x = 0; x < 16; x++) {
        for (let z = 0; z < 16; z++) {
          chunk.setSkyLight({ x, y, z }, 15)
        }
      }
    }
    return chunk
  }

  // Configuration-phase frames arrive before playerJoin, so the listeners are
  // attached as soon as the server accepts the login.
  server.on('login', client => {
    // #21: the code of conduct. The library's login handler writes
    // `finish_configuration` as soon as the client acknowledges login, so a
    // gate sent after playerJoin would arrive in play and be parsed as the
    // wrong packet. Wrap this connection's writer: the gate goes out where the
    // finish would have, and the finish waits for the answer.
    const write = client.write.bind(client)
    let finishHeld = false
    let finishParams = null
    if (codeOfConduct) {
      client.write = (name, params, ...rest) => {
        if (name !== 'finish_configuration') return write(name, params, ...rest)
        finishHeld = true
        finishParams = params
        received.codeOfConductSends++
        write('code_of_conduct', { contents: CODE_OF_CONDUCT_TEXT })
        log('sendCodeOfConduct', { contents: CODE_OF_CONDUCT_TEXT })
        return false
      }
    }
    // Always recorded, even when this fake sends no gate: an accept with no
    // gate in front of it is exactly the leak #21 is about.
    client.on('accept_code_of_conduct', () => {
      received.codeOfConductAccepts++
      log('receivedAcceptCodeOfConduct', { held: finishHeld })
      if (!finishHeld) return
      // The gate is answered: finish configuration and drop the wrapper, so a
      // later finish write on this connection is the library's own again.
      finishHeld = false
      client.write = write
      write('finish_configuration', finishParams ?? {})
    })
    client.on('custom_payload', packet => {
      const brand = packet.channel === 'minecraft:brand' ? decodeBrand(packet.data) : null
      received.customPayloads.push({ channel: packet.channel, data: packet.data, brand })
      log('receivedCustomPayload', { channel: packet.channel, brand })
    })
    client.on('settings', packet => {
      // The state matters: the puppet's own client sends its library defaults
      // in configuration, before any play login advertises the cap, and the
      // proxy re-sends the packet in play with the cap (#18).
      received.settings.push({ ...packet, state: client.state })
      log('receivedSettings', {
        state: client.state,
        locale: packet.locale,
        viewDistance: packet.viewDistance,
        skinParts: packet.skinParts,
        mainHand: packet.mainHand
      })
    })
  })

  server.on('playerJoin', client => {
    received.logins++
    log('playerJoin', { address: client.socket.remoteAddress })

    client.write('login', { ...mcData.loginPacket, entityId: 42, viewDistance: join.viewDistance })
    client.write('game_state_change', { reason: 'level_chunks_load_start', gameMode: 0 })
    client.write('position', { teleportId: ++teleportSeq, ...join.position, dx: 0, dy: 0, dz: 0, flags: 0 })
    // #1126: the square, in front of the terrain a client judges by it. A caller
    // that states no centre writes no frame, and the chunk below is then a chunk
    // no client can place.
    if (viewCentre !== null) {
      client.write('update_view_position', { chunkX: viewCentre.chunkX, chunkZ: viewCentre.chunkZ })
    }
    const chunkMode = chunkModeOf(chunks)
    if (chunkMode === 'full') {
      const chunk = makeFlatChunk()
      const light = chunk.dumpLight()
      client.write('chunk_batch_start', {})
      client.write('map_chunk', {
        x: 0,
        z: 0,
        heightmaps: [],
        chunkData: chunk.dump(),
        blockEntities: [],
        skyLightMask: light.skyLightMask,
        blockLightMask: light.blockLightMask,
        emptySkyLightMask: light.emptySkyLightMask,
        emptyBlockLightMask: light.emptyBlockLightMask,
        skyLight: light.skyLight,
        blockLight: light.blockLight
      })
      client.write('chunk_batch_finished', { batchSize: 1 })
    } else if (chunkMode === 'empty') {
      client.write('chunk_batch_start', {})
      client.write('chunk_batch_finished', { batchSize: 0 })
    }

    // A real backend sends the player inventory after the join settles. One
    // sentinel slot makes a later full frame detectable: if the cache layered
    // the frames instead of replacing the base, the sentinel would survive.
    const joinItems = Array.from({ length: INVENTORY_SLOTS }, emptySlot)
    joinItems[JOIN_SENTINEL_SLOT] = itemStack(3, 1)
    client.write('window_items', { windowId: 0, stateId: 0, items: joinItems, carriedItem: emptySlot() })

    client.on('position', p => {
      received.positions.push(p)
      log('receivedPosition', { x: p.x, y: p.y, z: p.z })
    })
    client.on('block_dig', p => {
      received.digs.push(p)
      log('receivedDig', { status: p.status, location: p.location })
    })
    client.on('block_place', p => {
      received.places.push(p)
      log('receivedPlace', { location: p.location })
    })
    client.on('chat_message', p => {
      received.chats.push(p)
      log('receivedChat', { message: p.message })
    })
    client.on('chat_command', p => {
      received.chatCommands.push(p)
      log('receivedChatCommand', { command: p.command })
    })
    client.on('chat_ack', p => {
      received.chatAcks.push(p)
      log('receivedChatAck')
    })
    client.on('chat_session_update', p => {
      received.chatSessionUpdates.push(p)
      log('receivedChatSessionUpdate')
    })
    client.on('message_acknowledgement', p => {
      received.messageAcknowledgements.push(p)
      log('receivedMessageAcknowledgement', { count: p.count })
    })
    client.on('teleport_confirm', p => {
      received.teleportConfirms.push(p.teleportId)
      log('receivedTeleportConfirm', { teleportId: p.teleportId })
    })
    client.on('keep_alive', p => {
      received.keepAlives.push(p.keepAliveId)
      log('receivedKeepAlive', { keepAliveId: String(p.keepAliveId) })
    })
    client.on('chunk_batch_received', p => {
      received.chunkBatchAcks.push(p.chunksPerTick)
      log('receivedChunkBatchAck', { chunksPerTick: p.chunksPerTick })
    })
    client.on('cookie_response', p => { received.cookieResponses.push(p) })
    client.on('resource_pack_receive', p => { received.resourcePackResponses.push(p) })
    client.on('pong', p => { received.pongs.push(p) })
    client.on('custom_click_action', p => {
      received.customClickActions.push(p)
      log('receivedCustomClickAction', { id: p.id })
    })
  })

  server.on('error', err => log('serverError', { error: err.message }))

  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })

  const boundPort = server.socketServer.address().port

  // Send a block_change to every connected client (works attached or detached).
  function sendBlockChange (pos, type = stoneState) {
    join.blockChange = { pos, type }
    for (const client of Object.values(server.clients)) {
      client.write('block_change', { location: pos, type })
    }
    log('sendBlockChange', { pos, type })
  }

  // Send one empty chunk to every connected client. No terrain and no light, which
  // is all a frame the leg judges by its coordinates needs (#1126).
  function sendChunk ({ x, z }) {
    for (const client of Object.values(server.clients)) {
      client.write('map_chunk', {
        x,
        z,
        heightmaps: [],
        chunkData: Buffer.alloc(0),
        blockEntities: [],
        skyLightMask: [],
        blockLightMask: [],
        emptySkyLightMask: [],
        emptyBlockLightMask: [],
        skyLight: [],
        blockLight: []
      })
    }
    log('sendChunk', { x, z })
  }

  // Send a new synchronize-player-position to every connected client.
  function sendPosition (pos, yaw = 0, pitch = 0) {
    join.position = { x: pos.x, y: pos.y, z: pos.z, yaw, pitch }
    for (const client of Object.values(server.clients)) {
      client.write('position', { teleportId: ++teleportSeq, x: pos.x, y: pos.y, z: pos.z, dx: 0, dy: 0, dz: 0, yaw, pitch, flags: 0 })
    }
    log('sendPosition', { pos, teleportId: teleportSeq })
  }

  // Spawn an entity at an absolute pose. `entityId` must not be the player's
  // 42. Position deltas only mean something after a frame like this one.
  function sendSpawnEntity ({ entityId = 99, x = 0, y = 64, z = 0, yaw = 0, pitch = 0 } = {}) {
    for (const client of Object.values(server.clients)) {
      client.write('spawn_entity', {
        entityId,
        objectUUID: '00000000-0000-0000-0000-000000000063',
        type: 1,
        x,
        y,
        z,
        velocity: { x: 0, y: 0, z: 0 },
        pitch,
        yaw,
        headPitch: 0,
        objectData: 0
      })
    }
    log('sendSpawnEntity', { entityId, x, y, z })
  }

  // Move an entity by a relative amount. The wire carries i16 in 1/4096 block,
  // so a whole block is 4096.
  function sendRelEntityMove ({ entityId = 99, dx = 0, dy = 0, dz = 0 } = {}) {
    for (const client of Object.values(server.clients)) {
      client.write('rel_entity_move', {
        entityId,
        dX: Math.round(dx * 4096),
        dY: Math.round(dy * 4096),
        dZ: Math.round(dz * 4096),
        onGround: true
      })
    }
    log('sendRelEntityMove', { entityId, dx, dy, dz })
  }

  // Correct an entity to an absolute position.
  function sendSyncEntityPosition ({ entityId = 99, x = 0, y = 64, z = 0, yaw = 0, pitch = 0 } = {}) {
    for (const client of Object.values(server.clients)) {
      client.write('sync_entity_position', {
        entityId,
        x,
        y,
        z,
        dx: 0,
        dy: 0,
        dz: 0,
        yaw,
        pitch,
        onGround: true
      })
    }
    log('sendSyncEntityPosition', { entityId, x, y, z })
  }

  // Send a full inventory window frame to every connected client. `items`
  // uses the 26.1 Slot shape (see emptySlot/itemStack).
  function sendWindowItems ({ windowId = 0, stateId = 0, items } = {}) {
    for (const client of Object.values(server.clients)) {
      client.write('window_items', { windowId, stateId, items, carriedItem: emptySlot() })
    }
    log('sendWindowItems', { windowId, stateId, slots: items?.length ?? 0 })
  }

  // Send one slot update to every connected client. `item` uses the same
  // 26.1 Slot shape as sendWindowItems.
  function sendSetSlot ({ windowId = 0, stateId = 0, slot, item } = {}) {
    for (const client of Object.values(server.clients)) {
      client.write('set_slot', { windowId, stateId, slot, item })
    }
    log('sendSetSlot', { windowId, stateId, slot, itemId: item?.itemId ?? null })
  }

  // One bundle of entity_equipment frames, the way Paper batches equipment
  // updates to a joining player: a delimiter, one frame per update, and a
  // closing delimiter. Every update carries two or more entries, because the
  // frame's terminator flag rides the high bit of each slot byte and only a
  // multi-entry frame depends on it (#82). The array type is
  // `topBitSetTerminatedArray`: every entry but the last sets the high bit.
  function sendEquipmentBundle ({
    updates = [{ entityId: 101, slots: [0, 1] }, { entityId: 102, slots: [0, 1, 2] }]
  } = {}) {
    for (const client of Object.values(server.clients)) {
      client.write('bundle_delimiter', {})
      for (const update of updates) {
        client.write('entity_equipment', {
          entityId: update.entityId,
          equipments: update.slots.map(slot => ({ slot, item: emptySlot() }))
        })
      }
      client.write('bundle_delimiter', {})
    }
    log('sendEquipmentBundle', { updates })
  }

  // Clientbound chat while detached: the proxy must not replay it to a later
  // client. It carries per-connection indexes and signature state.
  function sendPlayerChat (message, globalIndex = 1) {
    for (const client of Object.values(server.clients)) {
      client.write('player_chat', {
        globalIndex,
        senderUuid: '00000000-0000-0000-0000-000000000002',
        index: 0,
        signature: undefined,
        plainMessage: message,
        timestamp: BigInt(Date.now()),
        salt: 0n,
        previousMessages: [],
        unsignedChatContent: nbt.comp({ text: nbt.string(message) }),
        filterType: 0,
        type: { chatType: 1 },
        networkName: nbt.comp({ text: nbt.string('Puppet') }),
        networkTargetName: undefined
      })
    }
    log('sendPlayerChat', { message, globalIndex })
  }

  // A control dialog in play (#16): the server asks the human a question with
  // one button. The shape is the one the library writes: the dialog NBT sits
  // inside the registry-entry holder's inline branch.
  function sendShowDialog ({ id, label = 'Loopback', state = 'play' } = {}) {
    const dialog = {
      type: 'compound',
      name: '',
      value: {
        type: { type: 'string', value: 'minecraft:multi_action' },
        actions: {
          type: 'list',
          value: {
            type: 'compound',
            value: [{
              action: { type: 'compound', value: { id: { type: 'string', value: id } } },
              label: { type: 'string', value: label }
            }]
          }
        }
      }
    }
    for (const client of Object.values(server.clients)) {
      client.write('show_dialog', { dialog: { data: dialog } })
    }
    log('sendShowDialog', { id, state })
  }

  // #98: the pack a server pushes on join. A play-state frame on this version,
  // which is where the live server sends it: one per connection, then never
  // again, because the puppet's accept closes the round.
  function sendResourcePack ({ uuid, url = 'https://example.invalid/loopback-pack.zip', hash = '', forced = false } = {}) {
    for (const client of Object.values(server.clients)) {
      client.write('add_resource_pack', { uuid, url, hash, forced })
    }
    log('sendResourcePack', { uuid, forced })
  }

  function sendClearDialog () {
    for (const client of Object.values(server.clients)) {
      client.write('clear_dialog', {})
    }
    log('sendClearDialog', {})
  }

  function sendSystemChat (message) {
    for (const client of Object.values(server.clients)) {
      client.write('system_chat', {
        content: nbt.comp({ text: nbt.string(message) }),
        isActionBar: false
      })
    }
    log('sendSystemChat', { message })
  }

  // #259: the body's own game mode and abilities, the two frames that say what a
  // player is in the world as. A body sends them whenever its mode changes, and a
  // rung needs one to prove a watcher's client is not put back in the driver's mode.
  function sendGameModeChange ({ gameMode = 0, reason = 3, flags = 0 } = {}) {
    for (const client of Object.values(server.clients)) {
      client.write('game_state_change', { reason, gameMode })
      client.write('abilities', { flags, flyingSpeed: 0.05, walkingSpeed: 0.1 })
    }
    log('sendGameModeChange', { gameMode, reason })
  }

  // A server transfer directive: the packet that must never reach the
  // attaching client (see the 2026-11-08 Skyblock incident).
  function sendTransfer (host = 'sky-2.excalia.fr', port = 25565) {
    for (const client of Object.values(server.clients)) {
      client.write('transfer', { host, port })
    }
    log('sendTransfer', { host, port })
  }

  // Cookie round trip on the puppet leg: store, then request.
  function sendStoreCookie (key, value) {
    for (const client of Object.values(server.clients)) {
      client.write('store_cookie', { key, value: Buffer.from(String(value)) })
    }
    log('sendStoreCookie', { key })
  }

  function sendCookieRequest (cookie) {
    for (const client of Object.values(server.clients)) {
      client.write('cookie_request', { cookie })
    }
    log('sendCookieRequest', { cookie })
  }

  function close () {
    for (const client of Object.values(server.clients)) {
      try { client.socket?.destroy() } catch {}
    }
    try { server.socketServer.closeAllConnections?.() } catch {}
    try { server.socketServer.close() } catch {}
  }

  return {
    server,
    port: boundPort,
    received,
    join,
    sendBlockChange,
    sendChunk,
    sendPosition,
    sendSpawnEntity,
    sendRelEntityMove,
    sendSyncEntityPosition,
    sendWindowItems,
    sendSetSlot,
    sendEquipmentBundle,
    sendPlayerChat,
    sendSystemChat,
    sendGameModeChange,
    sendTransfer,
    sendStoreCookie,
    sendCookieRequest,
    sendShowDialog,
    sendClearDialog,
    sendResourcePack,
    close
  }
}
