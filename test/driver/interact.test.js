// What the driver's interact op presses, and what it answers when it pressed nothing (#1210).
//
// #1210 is the owner's "my click on the server's PNJ does nothing" made measurable. The mod
// could break and place blocks, read the entity list, and press a GUI row (#1198), and it had
// no way to produce the one frame a right-click on an entity produces: use_entity. So the
// complaint had three causes that read the same from outside - a swallowed click, a frame the
// front dropped, a frame the backend ignored - and none of them could be told apart.
//
// Two properties of this op decide whether the answer is worth anything, and each one fails
// silently. A target the client did not pick, or a frame the mod built itself, is a press that
// proves something about the mod rather than about the client. And an op that reports a press
// when it reached nothing turns "the backend was silent" into a result it never had, which is
// the false green the refusal exists to prevent.
//
// The op answers with the body it pressed, where that body is, and the point it pressed. It
// does not and cannot answer where the frame went: the front's own records do that, and
// tools/driver/README.md names the two (#269: a spectator's frames go nowhere by design).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { blockAfter } from '../support/source-scan.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SERVER = 'tools/driver/src/main/java/eu/monoplayer/driver/DriverServer.java'
const README = 'tools/driver/README.md'
const HELPER = 'tools/driver/driver-client.mjs'

const read = file => readFileSync(path.join(ROOT, file), 'utf8')
const source = () => read(SERVER)

// One method's body, from its signature to the brace that closes it. Slicing to the
// matching brace rather than to the next signature keeps a reader pinned to itself when the
// op beside it is renamed or moved.
function method (signature) {
  const text = source()
  const start = text.indexOf(signature)
  assert.ok(start > -1, SERVER + ' holds ' + signature)
  return text.slice(start, blockAfter(text, signature, signature + ' in ' + SERVER).close + 1)
}

// One arm of the dispatch switch, from its case label to the next one.
function caseBody (name) {
  const dispatch = method('private JsonObject dispatch(')
  const at = dispatch.indexOf('case "' + name + '":')
  assert.ok(at > -1, 'dispatch holds case "' + name + '":')
  const next = dispatch.indexOf('case "', at + name.length + 8)
  return dispatch.slice(at, next === -1 ? dispatch.length : next)
}

// Every key an answer writes, from the two Gson calls that write one.
function writtenKeys (body) {
  return [...body.matchAll(/\b[a-zA-Z]+\.add(?:Property)?\("([a-zA-Z]+)"/g)].map(([, name]) => name)
}

test('the op takes the id entities reports, or nothing for the crosshair', () => {
  // Both forms are the ticket's, and the id form exists because a body 30 blocks away is never
  // under the crosshair: the client picks entities only within its own reach. An id that is not
  // a number is refused at the door, because Gson answers has() true for a JSON null and
  // getAsInt would throw on the frame a caller never sent.
  const body = caseBody('interact')
  assert.match(body, /isNumber\(request, "id"\)/, 'the id is checked for being a number before it is read')
  assert.match(body, /interactAnswer\(/, 'interact answers through the one refusal builder')
  const worker = method('private JsonObject interact(')
  assert.match(worker, /id == null/, 'no id is the crosshair, and that is a branch of its own')
  assert.match(worker, /requireWorld\(\)/,
    'interact must refuse outside a world: a picker client has no player, no level and no game mode')
})

test("the press is the vanilla call the input path ends in, and no packet of the mod's own", () => {
  // MultiPlayerGameMode.interact writes the use_entity frame and nothing else: it is the call
  // Minecraft.startUseItem reaches with an entity under the crosshair. A hand-built
  // ServerboundInteractPacket would be a second mechanism, and the frame a run measured would
  // then be the mod's rather than the client's.
  const worker = method('private JsonObject interact(')
  assert.match(worker, /mc\.gameMode\.interact\(/, 'the press is the client own interact call')
  assert.match(worker, /InteractionHand\.MAIN_HAND/, 'the press names the hand it uses')
  assert.doesNotMatch(worker, /ServerboundInteractPacket/,
    'the mod writes no packet of its own: the client call is the frame')
  assert.doesNotMatch(worker, /new [A-Za-z]*Packet\(/,
    'a packet the mod encodes is a frame the client never wrote')
})

test("the crosshair target is the client's own pick", () => {
  // The entity under the crosshair is the client's hitResult, recomputed every frame from the
  // player's rotation. A second raycast here would be the mod's opinion of what a person is
  // aiming at, and the two disagree the moment the op aims without moving the client.
  const worker = method('private JsonObject interact(')
  assert.match(worker, /mc\.hitResult instanceof EntityHitResult/,
    'the crosshair target is the hit result the client itself drew the crosshair from')
  assert.match(worker, /\.getEntity\(\)/, 'the target is the entity that hit result names')
})

test("a named entity comes from the client's own level", () => {
  // The id is the one the entities op reports, which is the client's own entity id. Reading it
  // anywhere else would let a run press a body this client does not hold, and the frame would
  // name an id the server has never heard of.
  const worker = method('private JsonObject interact(')
  assert.match(worker, /mc\.level\.getEntity\(id\)/, 'the id is resolved in the client level')
  assert.match(worker, /getBoundingBox\(\)\.getCenter\(\)/,
    'a named body is pressed at the centre of its own box, the point the server validates the frame against')
})

test('an interact that pressed nothing answers with the bodies it could have', () => {
  // "Nothing under the crosshair" and "that body is not in this level" are the two ways to press
  // nothing, and both are a finding rather than a success: the complaint this ticket makes
  // measurable is a click that reached nothing, so an op that reports one as a press answers the
  // question with a result it does not have.
  const worker = method('private JsonObject interact(')
  assert.match(worker, /notAimed\(/, 'a press that reached nothing answers through notAimed')
  assert.doesNotMatch(worker, /\bok\(/, 'the worker itself never builds a success envelope')
  const refusal = method('private JsonObject notAimed(')
  assert.match(refusal, /reason/, 'the refusal carries the sentence')
  assert.match(refusal, /inLevel/, 'the refusal says how many bodies the level held, so an empty level is not a missing aim')
  assert.match(refusal, /nearest/, 'the refusal names the nearest body, which is the one the caller probably meant')
  const answer = method('private static JsonObject interactAnswer(')
  assert.match(answer, /error\(/, 'a refusal is an error envelope')
  assert.match(answer, /ok\(result\)/, 'the press is the only path to a success envelope')
  assert.match(answer, /inLevel/, 'the error envelope carries the count')
  assert.match(answer, /nearest/, 'the error envelope carries the nearest body')
})

test('the answer names the frame the client wrote and claims no delivery', () => {
  // The mod sees a socket it does not own: it can say which call it made and never whether the
  // bytes reached the backend. That half is the front own record, and a payload that claimed
  // delivery would make a spectator dropped frame read as a delivered one (#269).
  const worker = method('private JsonObject interact(')
  assert.match(worker, /addProperty\("frame", "use_entity"\)/,
    'the answer names the frame the client call writes')
  const written = writtenKeys(worker)
  // Over the keys and not the text: a comment may name the front's half, and a comment is not
  // a field a caller reads.
  for (const name of ['delivered', 'forwarded', 'relayed']) {
    assert.ok(!written.includes(name), 'the answer writes no ' + name + ': where the frame went is the front\'s record')
  }
  for (const field of ['reach', 'hand', 'shiftKeyDown']) {
    assert.ok(written.includes(field), 'the answer writes ' + field)
  }
})

test('a body the client cannot reach is refused rather than pressed', () => {
  // Minecraft.startUseItem refuses an entity out of range before it calls interact, and the
  // server discards an out-of-reach interact with no reply at all
  // (ServerGamePacketListenerImpl.handleInteract). A frame written anyway is one no world reads,
  // and it reaches the front's record looking exactly like the complaint this op measures:
  // relayed, and the backend silent.
  const worker = method('private JsonObject interact(')
  const gate = worker.indexOf('isWithinEntityInteractionRange(')
  const press = worker.indexOf('mc.gameMode.interact(')
  assert.ok(gate > -1, 'the reach is checked with the client own predicate')
  assert.ok(gate < press, 'the reach check runs before the call that writes the frame')
  assert.match(worker.slice(gate, press), /refused\.add\("entity"/,
    'that refusal carries the body the caller asked about, not only the nearest one')
  assert.match(method('private static JsonObject interactAnswer('), /"entity"/,
    'the envelope forwards the body a refusal carries')
})

test('the page lists the op beside the others and the fields its answer writes', () => {
  // The command table and the answer shape are written by hand, so an op whose fields moved
  // leaves the page describing a payload the mod no longer sends. Both directions are read: a
  // key the page lists and the code does not write, and a key the code writes and the page does
  // not list.
  const page = read(README)
  const row = page.split('\n').find(entry => entry.startsWith('| `interact'))
  assert.ok(row, README + ' has an interact row in its command table')

  const blocks = [...page.matchAll(/```json\n([\s\S]*?)```/g)].map(match => match[1])
  const block = blocks.find(candidate => candidate.includes('"frame": "use_entity"'))
  assert.ok(block, README + ' has a JSON example holding the interact answer')
  const example = JSON.parse(block)
  const worker = method('private JsonObject interact(')
  const listed = new Set([...Object.keys(example), ...Object.keys(example.hit ?? {})])
  // The reach refusal is written inside this method too, so its fields are the refusal case's
  // to pin, and the three of a point belong to the `hit` object this case lists separately.
  const refusalFields = ['reason', 'inLevel']
  for (const key of writtenKeys(worker)) {
    if (['x', 'y', 'z', ...refusalFields].includes(key)) continue
    assert.ok(listed.has(key), 'the code writes ' + key + ' and the page does not list it')
  }
  for (const key of listed) {
    assert.ok(writtenKeys(worker).includes(key),
      'the page lists ' + key + ' and the answer does not write it')
  }
  // The example is the payload the envelope carries, as every other payload example on this
  // page is. A caller who read the envelope off it would look for the frame at the top level.
  assert.ok(!('ok' in example), 'the answer example is the payload, not the envelope around it')
  // The row inside the answer is the entities op row, not a second shape for the same body.
  assert.match(worker, /entityRow\(/, 'the answer carries the row entityRow writes')
  // The row's own keys, without the three the position object inside it writes.
  const rowShape = writtenKeys(method('private JsonObject entityRow('))
    .filter(key => !['x', 'y', 'z'].includes(key))
    .sort()
  assert.deepEqual(Object.keys(example.entity).sort(), rowShape,
    'the example body is the row the mod sends, field for field')
  assert.deepEqual(Object.keys(example.entity.pos).sort(), ['x', 'y', 'z'],
    'the example body carries the position the row carries')
})

test('the documented refusals are the two shapes the code writes, and the envelope copies them', () => {
  // Two refusals, two shapes: a press that reached no body carries the nearest one, and a body
  // out of reach carries the body it was asked about. The page shows both, and the envelope
  // copies exactly the fields they write, so a field renamed in the code and left behind on the
  // page fails here rather than in a run at a live client.
  const page = read(README)
  const blocks = [...page.matchAll(/```json\n([\s\S]*?)```/g)].map(match => match[1])
  const refusals = blocks.filter(block => block.includes('"ok": false')).map(block => JSON.parse(block))
  assert.equal(refusals.length, 2, README + ' shows both interact refusals')
  const noTarget = refusals.find(entry => 'nearest' in entry)
  const noReach = refusals.find(entry => 'entity' in entry)
  assert.ok(noTarget !== undefined, 'one refusal carries the nearest body')
  assert.ok(noReach !== undefined, 'one refusal carries the body the caller named')
  assert.match(noTarget.error, /crosshair/, 'a refusal that found nothing says what it aimed at')
  assert.match(noReach.error, /reach/, 'a refusal out of reach says which boundary it hit')
  assert.match(method('private JsonObject notAimed('), /nearest/, 'the code writes the nearest body')
  const copied = method('private static JsonObject interactAnswer(').match(/new String\[\]\s*\{([^}]*)\}/)
  assert.ok(copied, 'interactAnswer copies a declared list of fields')
  const fields = [...copied[1].matchAll(/"([a-zA-Z]+)"/g)].map(([, name]) => name).sort()
  const shown = [...new Set([...Object.keys(noTarget), ...Object.keys(noReach)])]
    .filter(key => key !== 'ok' && key !== 'error')
    .sort()
  assert.deepEqual(fields, shown,
    'the envelope copies the fields the two refusals write, and the page shows no other')
})

test('the helper sends an id only when it was given one', () => {
  // Number('sheep') is NaN, which JSON writes as null, and the mod reads a null id as the
  // crosshair - so a typo would silently press whatever the client happens to be aiming at.
  // The helper refuses it instead.
  const helper = read(HELPER)
  assert.match(helper, /op === 'interact'/, 'the helper knows the op')
  assert.match(helper, /request\.id = id/, 'the helper forwards the id it checked')
  assert.match(helper, /\^\\d\+\$/, 'the helper checks the id is whole digits before forwarding it')
  assert.match(helper, /Number\.isSafeInteger\(id\)/,
    'and that it is an id an int can carry: a value past 2^53 arrives rounded')
  assert.match(helper, /process\.exit\(2\)/, 'a bad id is refused with the usage, not sent')
  assert.match(helper, /usage: driver-client\.mjs interact \[id\]/, 'the refusal says how to call it')
})
