// #1014: the header bytes a per-channel delivery decision reads, and since #1040 the
// reader the attach replay agrees with when it restates the centre it states.
//
// A client of this leg keeps one square of chunks: the centre and the radius it
// was last told. The frames that state the square are the only place it is
// written down, and the decision about a frame is made where the frame is
// written — one frame, one client (src/legs/live-front.js, bodyFrameWithheld).
// That place holds a buffer and a name, and no decoded state, so this module is
// the reading of the few bytes that answer "where".
//
// Six shapes, all at the head of the frame, after the packet id:
//
//   map_chunk             x i32, z i32
//   unload_chunk          chunkZ i32, chunkX i32  (z first: the wire's order)
//   update_light          chunkX VarInt, chunkZ VarInt
//   update_view_position  chunkX VarInt, chunkZ VarInt
//   update_view_distance  viewDistance VarInt
//   login                 entityId i32, isHardcore bool, the world names, then
//                         maxPlayers VarInt and viewDistance VarInt
//
// A chunk coordinate is a signed 32-bit value in both shapes: an i32 reads it
// as one, and a VarInt carries it as two's complement, so the unsigned VarInt
// is converted back.
//
// Nothing here throws and nothing here guesses. A frame this module does not
// read answers null, and so does a frame cut too short to hold its header: a
// caller that cannot tell where a frame is must not decide anything about it.

import { decodeVarInt } from './client-settings.js'

const CHUNK_I32 = new Set(['map_chunk', 'unload_chunk'])
const CHUNK_VARINT = new Set(['update_light', 'update_view_position'])

const I32_HEADER = 8
const ID_LIMIT = 5
const LOGIN = 'login'
// The world names one login may carry. A dimension list is a handful; a frame
// claiming more is not a login this reader walks, and walking it would read the
// bytes after it as a count.
const MAX_WORLD_NAMES = 256
// entityId i32, then isHardcore bool.
const LOGIN_BEFORE_WORLDS = 5

// The VarInt carrying a signed coordinate, converted back to a signed integer.
function signedVarInt (buffer, offset) {
  const read = decodeVarInt(buffer, offset)
  if (read === null) return null
  return { value: read.value | 0, bytes: read.bytes }
}

// { kind: 'chunk' | 'view_centre', x, z } or { kind: 'view_radius', radius } or
// null. Which fields are read is decided by the name, because the wire's field
// order is what differs between the frames rather than what they mean.
export function frameHeader (name, buffer) {
  if (typeof name !== 'string' || !Buffer.isBuffer(buffer)) return null
  const id = decodeVarInt(buffer, 0)
  if (id === null || id.bytes > ID_LIMIT) return null
  const body = id.bytes

  if (CHUNK_I32.has(name)) {
    if (buffer.length < body + I32_HEADER) return null
    // unload_chunk writes its z before its x, and the two are the same type, so
    // the name is the only thing that says which field is which.
    const first = buffer.readInt32BE(body)
    const second = buffer.readInt32BE(body + 4)
    const z = name === 'unload_chunk' ? first : second
    const x = name === 'unload_chunk' ? second : first
    return { kind: 'chunk', x, z }
  }

  if (CHUNK_VARINT.has(name)) {
    const x = signedVarInt(buffer, body)
    if (x === null) return null
    const z = signedVarInt(buffer, body + x.bytes)
    if (z === null) return null
    return { kind: name === 'update_view_position' ? 'view_centre' : 'chunk', x: x.value, z: z.value }
  }

  if (name === 'update_view_distance') {
    const radius = signedVarInt(buffer, body)
    if (radius === null || radius.value < 0) return null
    // `bytes` is how wide the field is, so a writer that restates the radius can refuse a frame it
    // would truncate rather than drop whatever follows (`join-synth.restateViewRadius`).
    return { kind: 'view_radius', radius: radius.value, bytes: radius.bytes }
  }

  if (name === LOGIN) {
    // The play login states the server's own view distance, and on a session that
    // never sends an update_view_distance it is the only statement of the square a
    // client holds. The fields before it are variable width: a count of world
    // names, each a VarInt length and its bytes, then a max-players VarInt.
    let at = body + LOGIN_BEFORE_WORLDS
    if (buffer.length < at) return null
    const worlds = decodeVarInt(buffer, at)
    if (worlds === null || worlds.value > MAX_WORLD_NAMES) return null
    at += worlds.bytes
    for (let index = 0; index < worlds.value; index++) {
      const length = decodeVarInt(buffer, at)
      if (length === null) return null
      at += length.bytes + length.value
      if (at > buffer.length) return null
    }
    const maxPlayers = decodeVarInt(buffer, at)
    if (maxPlayers === null) return null
    at += maxPlayers.bytes
    const radius = signedVarInt(buffer, at)
    if (radius === null || radius.value < 0) return null
    return { kind: 'view_radius', radius: radius.value }
  }

  return null
}
