// What the driver's status op answers about the crosshair, and what it cannot (#1212).
//
// #1212 is the owner's "my clicks on a Spigot NPC and on a plugin crate produce left-click frames
// and no right-click frame at all". The front sees attack frames and never use_entity or
// block_place, and no instrument in the tree read what the client believed its crosshair was on,
// so three causes read the same from outside: a screen took the click, the click landed on nothing,
// the click landed on a body the server ignored.
//
// Two properties decide whether the answer is worth anything, and each fails silently. Read from a
// raycast of the mod's own it would be the mod's opinion of the crosshair rather than the client's,
// and the two disagree the moment the op aims without moving the client. And a miss read as a block
// would call the sky a target: the client builds a miss with BlockHitResult.miss, so the class of a
// hit result never says whether it hit.
//
// The field presses nothing and takes no argument. interact is the op that presses what it finds,
// and the two answers quote the same reach number.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { blockAfter } from '../support/source-scan.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SERVER = 'tools/driver/src/main/java/eu/monoplayer/driver/DriverServer.java'
const README = 'tools/driver/README.md'

const read = file => readFileSync(path.join(ROOT, file), 'utf8')

// One method's body, from its signature to the brace that closes it. Slicing to the matching brace
// rather than to the next signature keeps a reader pinned to itself when the op beside it is renamed
// or moved.
function method (signature) {
  const text = read(SERVER)
  const start = text.indexOf(signature)
  assert.ok(start > -1, SERVER + ' holds ' + signature)
  return text.slice(start, blockAfter(text, signature, signature + ' in ' + SERVER).close + 1)
}

// Every key an answer writes, from the two Gson calls that write one.
function writtenKeys (body) {
  return [...body.matchAll(/\b[a-zA-Z]+\.add(?:Property)?\("([a-zA-Z]+)"/g)].map(([, name]) => name)
}

// The three JSON examples the page shows, one per kind, as the payloads they are: the example holds
// the field and not the status envelope around it, the way every other payload example on the page
// does.
function examples () {
  const blocks = [...read(README).matchAll(/```json\n([\s\S]*?)```/g)].map(match => match[1])
  const parsed = blocks.flatMap(block => {
    try {
      return [JSON.parse(block)]
    } catch {
      return []
    }
  })
  // A record carries its hit under a key of its own and no top-level kind, so the kind selects the
  // three and the observation record cannot be read as a fourth.
  const hits = parsed.filter(entry => typeof entry === 'object' && entry !== null && 'kind' in entry)
  assert.equal(hits.length, 3, README + ' shows one example per kind of hit')
  return hits
}

test('the crosshair is the client own hit result, not a raycast of the mod', () => {
  // mc.hitResult is recomputed every frame from the player's rotation and is what the crosshair is
  // drawn from and what the client's own use button reads. A second pick here would be the mod's
  // opinion, and a run that quotes it would measure the instrument.
  const worker = method('private JsonObject hitInfo(')
  assert.match(worker, /mc\.hitResult/, 'the field is the hit result the client itself holds')
  assert.doesNotMatch(worker, /raycast|clip\(|projectView|getEntityHitResult/,
    'the mod runs no raycast of its own: the client already ran one')
})

test('a miss is read by the hit type, because a miss is a block hit result too', () => {
  // BlockHitResult.miss is the value Minecraft.pick leaves on the sky, so its class is
  // BlockHitResult and an instanceof check alone would report a block for every miss.
  const worker = method('private JsonObject hitInfo(')
  const type = worker.indexOf('hit.getType()')
  // The block arm is a cast, not an instanceof: a miss reaches the cast too, so the cast is the
  // place a guard that read the class first would call the sky a block.
  const block = worker.indexOf('(BlockHitResult) hit')
  const entity = worker.indexOf('instanceof EntityHitResult')
  assert.ok(type > -1, 'the kind is decided by the hit result type')
  assert.match(worker.slice(type, type + 120), /HitResult\.Type\.MISS/,
    'the miss arm is the type the client builds its miss with')
  assert.ok(type < block && type < entity, 'the type decides before either class does')
  assert.match(worker.slice(block, block + 40), /BlockHitResult\) hit/,
    'and the cast is unreachable for a miss, because the type returned first')
})

test('the three kinds are the three the client can hold, and the payload names each', () => {
  const worker = method('private JsonObject hitInfo(')
  for (const kind of ['entity', 'block', 'miss']) {
    assert.ok(worker.includes('addProperty("kind", "' + kind + '")'),
      'the field carries the kind ' + kind + ' as an arm of its own')
  }
  const kinds = [...worker.matchAll(/addProperty\("kind", "([a-z]+)"\)/g)].map(([, name]) => name)
  assert.deepEqual(kinds.sort(), ['block', 'entity', 'miss'],
    'every kind the client can hold is an arm, and no arm invents one')
})

test('the answer carries the point the client would hand a frame', () => {
  // Every kind answers with a point: the entity form and the block form of the client's use button
  // both put this vector in the frame, so it is the one field the server side of a right-click needs.
  const worker = method('private JsonObject hitInfo(')
  assert.equal((worker.match(/add\("point",/g) ?? []).length, 2,
    'the miss arm and the other two answer with the point, and a hit result that is absent has none')
  assert.match(worker, /hit == null \? JsonNull\.INSTANCE : pointRow\(/,
    'a hit result that is absent is null rather than a point at the origin')
  const point = method('private static JsonObject pointRow(')
  assert.deepEqual(writtenKeys(point).sort(), ['x', 'y', 'z'], 'a point is the three coordinates')
})

test('an entity row says whether the client would press it', () => {
  // The reach predicate is the client's own, so hit and interact cannot disagree about whether a body
  // is pressable, and the distance beside it is the one that predicate compares: the eye to the
  // nearest point of the box, never the feet-to-body number an entities row carries.
  const worker = method('private JsonObject hitInfo(')
  assert.match(worker, /isWithinEntityInteractionRange\(/, 'the in-reach answer is the client own predicate')
  assert.match(worker, /getBoundingBox\(\)\.distanceToSqr\(mc\.player\.getEyePosition\(\)\)/,
    'the distance is the eye to the box, the measurement that predicate compares')
  assert.match(worker, /mc\.player == null/,
    'a hit result can stand while there is no player, and then neither field is measured against nobody')
})

test('a block row is the position and the face the ray entered through', () => {
  const worker = method('private JsonObject hitInfo(')
  assert.match(worker, /getBlockPos\(/, 'a block hit result carries the position it hit')
  assert.match(worker, /getDirection\(\)\.getName\(\)/, 'and the face, under the name the protocol uses')
  const row = method('private static JsonObject blockRow(')
  assert.deepEqual(writtenKeys(row).sort(), ['x', 'y', 'z'], 'a block position is three integers')
})

test('the field presses nothing', () => {
  // The op this ticket exists for reads. A field that pressed would turn the answer into an action,
  // and the owner asked for an instrument, not a controller.
  const worker = method('private JsonObject hitInfo(')
  for (const refusal of ['mc.gameMode', 'startUseItem', 'interact(', 'setYRot', 'setXRot', 'setDown']) {
    assert.doesNotMatch(worker, new RegExp(refusal.replace(/[.()]/g, '\\$&')),
      'hit presses nothing: it must not reach ' + refusal)
  }
  assert.doesNotMatch(worker, /Packet/, 'and writes no frame')
})

test('status answers with it, so one read carries the screen and the crosshair together', () => {
  // The three causes are told apart by one record: a screen that could take the click sits beside
  // this field in the same payload, so a run needs one read and not two that disagree about when
  // they were taken.
  const status = method('private JsonObject status(')
  assert.match(status, /out\.add\("hit", hitInfo\(\)\)/, 'status carries the field')
  assert.match(status, /addProperty\("food"/, 'and the hunger bar the player sees, which a click that ate an item moves')
  const page = read(README)
  const row = page.split('\n').find(entry => entry.startsWith('| `status'))
  assert.ok(row, README + ' has a status row in its command table')
  assert.match(row, /`hit`/, 'the status row names the field it now answers with')
})

test('the page lists every field the code writes, and the code writes every field the page lists', () => {
  // The examples are written by hand, so a field renamed in the code and left behind on the page
  // leaves the page describing a payload the mod no longer sends. Both directions are read.
  // The three methods that write a field of this answer: the field itself, and the two row
  // builders it hands a point and a block position to.
  const written = new Set([
    ...writtenKeys(method('private JsonObject hitInfo(')),
    ...writtenKeys(method('private static JsonObject pointRow(')),
    ...writtenKeys(method('private static JsonObject blockRow('))
  ])
  const [entity, block, miss] = examples()
  const listed = new Set([
    ...Object.keys(entity),
    ...Object.keys(entity.point),
    ...Object.keys(entity.entity),
    ...Object.keys(block),
    ...Object.keys(block.block),
    ...Object.keys(block.block.pos),
    ...Object.keys(miss)
  ])
  for (const key of written) {
    assert.ok(listed.has(key), 'the code writes ' + key + ' and the page does not list it')
  }
  for (const key of listed) {
    assert.ok(written.has(key), 'the page lists ' + key + ' and the answer does not write it')
  }
  // One example per kind, and each one is the shape that kind carries: an entity arm has a body's
  // row and no block, and the reverse, so a reader cannot take one for the other.
  assert.equal(entity.kind, 'entity')
  assert.deepEqual(Object.keys(entity.entity).sort(), ['distance', 'id', 'inReach', 'name', 'type'])
  assert.equal(entity.block, undefined, 'an entity arm carries no block')
  assert.equal(block.kind, 'block')
  assert.deepEqual(Object.keys(block.block).sort(), ['face', 'pos'])
  assert.deepEqual(Object.keys(block.block.pos).sort(), ['x', 'y', 'z'])
  assert.equal(block.entity, undefined, 'a block arm carries no entity')
  assert.equal(miss.kind, 'miss')
  assert.deepEqual(Object.keys(miss).sort(), ['kind', 'point'], 'a miss carries nothing to name')
  // The examples are payloads and not envelopes, the way every other payload example on this page is.
  for (const example of [entity, block, miss]) assert.ok(!('ok' in example), 'the example is the payload, not the envelope')
})
