// #1014: the few bytes a per-channel delivery decision reads.
//
// A client keeps one square of chunks, and the two frames that declare it are the
// only place that square is written down. A delivery decision is made where the
// bytes are written — one frame, one client — so it reads the frame's header rather
// than the decoded state the core keeps: the front leg holds the buffer and the
// name, and nothing else.
//
// Fixtures are encoded by the protocol library and read back by the reader under
// test, so the field order and the field types are the vendored 26.x tables' rather
// than this file's opinion. Two of the shapes are traps: \`unload_chunk\` writes z
// before x, and the chunk coordinates are signed VarInts, so a negative one is two's
// complement in five bytes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import mc from 'minecraft-protocol'
import minecraftData from 'minecraft-data'

import { frameHeader } from '../../src/core/frame-header.js'

const VERSION = '26.1'
const writer = mc.createSerializer({ state: 'play', isServer: true, version: VERSION })
const encode = (name, params) => writer.createPacketBuffer({ name, params })

const LIGHT = {
  skyLightMask: [],
  blockLightMask: [],
  emptySkyLightMask: [],
  emptyBlockLightMask: [],
  skyLight: [],
  blockLight: []
}

test('#1014 a map_chunk\'s square is read from its header', () => {
  assert.deepEqual(frameHeader('map_chunk', encode('map_chunk', {
    x: 37, z: -12, heightmaps: [], chunkData: Buffer.alloc(0), blockEntities: [], ...LIGHT
  })), { kind: 'chunk', x: 37, z: -12 })
})

test('#1014 an unload_chunk writes z before x, and both are read', () => {
  assert.deepEqual(frameHeader('unload_chunk', encode('unload_chunk', { chunkX: -3, chunkZ: 2147483647 })),
    { kind: 'chunk', x: -3, z: 2147483647 })
})

test('#1014 an update_light\'s signed VarInt coordinates are read as signed', () => {
  assert.deepEqual(frameHeader('update_light', encode('update_light', { chunkX: -1, chunkZ: 2, ...LIGHT })),
    { kind: 'chunk', x: -1, z: 2 })
  assert.deepEqual(frameHeader('update_light', encode('update_light', { chunkX: -30000000, chunkZ: 0, ...LIGHT })),
    { kind: 'chunk', x: -30000000, z: 0 })
})

test('#1014 the two frames that declare the square are read', () => {
  assert.deepEqual(frameHeader('update_view_position', encode('update_view_position', { chunkX: -7, chunkZ: 19 })),
    { kind: 'view_centre', x: -7, z: 19 })
  // `bytes` is the width of the field: the reader states it so a writer that restates the radius can
  // refuse a frame it would truncate (#1132).
  const radius = encode('update_view_distance', { viewDistance: 12 })
  assert.deepEqual(frameHeader('update_view_distance', radius), {
    kind: 'view_radius', radius: 12, bytes: radius.length - 1
  })
})

test('#1014 the play login\'s own view distance is read past its world names', () => {
  const mcd = minecraftData(VERSION)
  const frame = encode('login', {
    ...mcd.loginPacket,
    entityId: 42,
    viewDistance: 12,
    worldNames: ['minecraft:overworld', 'minecraft:the_nether', 'minecraft:the_end']
  })

  assert.deepEqual(frameHeader('login', frame), { kind: 'view_radius', radius: 12 })

  // A world list of a different length moves the field, so the walk is what is
  // tested rather than a fixed offset.
  const one = encode('login', { ...mcd.loginPacket, worldNames: ['minecraft:overworld'], viewDistance: 4 })
  assert.deepEqual(frameHeader('login', one), { kind: 'view_radius', radius: 4 })
  // An empty list is a legal shape too, and the field is then five bytes nearer.
  const none = encode('login', { ...mcd.loginPacket, worldNames: [], viewDistance: 32 })
  assert.deepEqual(frameHeader('login', none), { kind: 'view_radius', radius: 32 })
})

test('#1014 a frame the decision does not read answers null, and so does a short one', () => {
  assert.equal(frameHeader('block_change', encode('block_change', { location: { x: 1, y: 2, z: 3 }, blockId: 1 })), null)
  assert.equal(frameHeader('chunk_batch_start', encode('chunk_batch_start', {})), null)
  assert.equal(frameHeader('map_chunk', Buffer.alloc(0)), null)
  assert.equal(frameHeader('map_chunk', Buffer.from([0x2d, 0x00])), null, 'a header cut short is not a square')
  assert.equal(frameHeader(null, encode('map_chunk', {
    x: 0, z: 0, heightmaps: [], chunkData: Buffer.alloc(0), blockEntities: [], ...LIGHT
  })), null)
})
