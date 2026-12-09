// What the driver's screen, click and clickAt ops read, held to the dialog a picker
// shows a joining client (#678, #1198).
//
// #678 asked whether a driven client can press the picker's Spectate button. The picker
// is not a GUI screen. It is a `minecraft:multi_action` dialog the front sends in the
// configuration phase (src/core/picker.js), and the client builds it as
// `MultiButtonDialogScreen`.
//
// #1198 is the half #678 did not reach. A dialog screen puts its action buttons inside a
// scroll container: `ScrollableLayout$Container`, an `AbstractContainerWidget` whose
// message is `CommonComponents.EMPTY`. The buttons are the container's children, so a
// reader that walked `screen.children()` and stopped there reported the box and never the
// button inside it, and the one row a picker client must press arrived with no label:
//
//   {"label":"","active":true,"visible":true,"x":369,"y":63,"width":220,"height":20}
//
// Read on the display host against the dev lane, 2026-12-09. Each case below pins a
// property that fails silently as "no button matched", which is a defect a run would have
// reported as a bad label.
//
// The press is a run on the display host. `tools/driver/README.md` records the one
// #1198 took, against the dev lane. #720 takes the fuller picker reading.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { blockAfter } from '../support/source-scan.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const SERVER = 'tools/driver/src/main/java/eu/monoplayer/driver/DriverServer.java'

const source = () => readFileSync(path.join(ROOT, SERVER), 'utf8')

// One method's body, from its signature to the brace that closes it. Slicing to the
// matching brace rather than to the next signature keeps a reader pinned to itself when
// the op beside it is renamed or moved.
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

test('one widget list answers for screen, for click and for clickAt', () => {
  // Two readers over two lists is #1198: screen listed the container, click listed the
  // other button, and neither could say what the third row was. The list is one call,
  // so a press can only land on a row the screen reports.
  for (const [signature, what] of [
    ['private JsonObject screenInfo(', 'screen'],
    ['private JsonObject clickButton(', 'click'],
    ['private JsonObject clickAt(', 'clickAt']
  ]) {
    assert.match(method(signature), /widgetsOn\(/,
      what + ' reads widgetsOn, the one widget list both other ops read')
  }
})

test('the widget list carries what a container holds, not only the screen children', () => {
  // The picker's buttons are grandchildren: screen, then ScrollableLayout$Container,
  // then the Button. A walk that stops at the screen's own children reports a box with
  // an empty label and calls the row unpressable.
  const walk = method('private static List<AbstractWidget> widgetsOn(') +
    method('private static void collectWidgets(')
  assert.match(walk, /screen\.children\(\)/, 'the walk starts at the screen children list')
  assert.match(walk, /instanceof AbstractWidget/, 'a widget is what a row is')
  assert.match(walk, /ContainerEventHandler/, 'a container is descended into, not reported in place of its children')
  assert.match(walk, /container\.children\(\)/, 'a container is read by the children list vanilla dispatches to')
})

test('click reads the children list a dialog screen builds its buttons into', () => {
  // A dialog built as anything but a screen, or a reader that walked one known button
  // class, would find nothing here and report "no button matched" instead of a bug.
  const body = method('private JsonObject clickButton(')
  assert.match(body, /mc\.gui\.screen\(\)/, 'click reads the current screen')
  assert.match(body, /instanceof AbstractButton/, 'click reads buttons by their supertype')
})

test('click needs no world, because a client in the picker has none', () => {
  // The configuration phase has no level and no player. A requireWorld() here would
  // refuse every press in the picker and read as a bad label.
  assert.doesNotMatch(method('private JsonObject clickButton('), /requireWorld\(/,
    'click must not require a world: the picker is shown before one exists')
})

test('clickAt chooses the row the client itself would dispatch to', () => {
  // The descent is the client's: getChildAt picks a child, a container is asked again,
  // and the widget that ends the walk is the one a person's click reaches. Hand-written
  // hit testing was the first version, and it claimed an order getChildAt does not have.
  const body = method('private JsonObject clickAt(')
  assert.match(body, /rowAt\(/, 'clickAt asks rowAt for the row under the point')
  assert.match(body, /mouseClicked\(/, 'clickAt delivers the event the widget decides on')
  assert.doesNotMatch(body, /requireWorld\(/,
    'clickAt must not require a world: the picker is shown before one exists')
  const descent = method('private static AbstractWidget rowAt(')
  assert.match(descent, /getChildAt\(/, 'the row is chosen by the client\'s own getChildAt')
  assert.match(descent, /instanceof ContainerEventHandler/, 'a container is asked for its own child')
})

test('clickAt presses only a row the screen read reports', () => {
  // The two sets are the same by construction: the descent may reach a widget no read
  // shows, and a press nobody can name is a press that proves nothing.
  assert.match(method('private JsonObject clickAt('), /widgets\.contains\(/,
    'clickAt refuses a row widgetsOn does not hold')
})

test('both press ops deliver the click the same way, through the widget', () => {
  // onPress is the button's own callback: it runs whatever the widget's state, so a
  // visible button that is inactive was pressed. One op refusing a widget the other
  // presses is the disagreement #1198 is about, one layer up.
  for (const signature of ['private JsonObject clickButton(', 'private JsonObject clickAt(']) {
    const body = method(signature)
    assert.match(body, /mouseClicked\(/, signature + ' delivers the click the widget decides on')
    assert.doesNotMatch(body, /onPress\(/, signature + ' does not press a widget the screen would refuse')
  }
})

test('both press ops refuse in one shape, naming the rows the screen offered', () => {
  // #1198 asks for "a coordinate outside every button is an error naming the buttons".
  // One builder, so a refusal for a point and a refusal for a label cannot describe the
  // screen differently, and a row with an empty label is still named by its rectangle.
  for (const op of ['click', 'clickAt']) {
    assert.match(caseBody(op), /pressAnswer\(/, op + ' answers through pressAnswer')
  }
  const answer = method('private static JsonObject pressAnswer(')
  assert.match(answer, /labels/, 'the refusal names the labels')
  assert.match(answer, /rows/, 'the refusal names the rows, so an empty label is still a rectangle')
  assert.match(answer, /refused/, 'the refusal names the row the point landed on')
})

test('clickAt refuses a coordinate it was never given, rather than reading zero', () => {
  // A client that forwards a missing argument sends null, and Gson answers has() true
  // for that, so getAsInt throws and the caller sees JsonNull instead of the sentence
  // that says what the op wanted.
  const body = caseBody('clickAt')
  assert.match(body, /isNumber\(request, "x"\)/, 'the x coordinate is checked for being a number')
  assert.match(body, /isNumber\(request, "y"\)/, 'the y coordinate is checked for being a number')
})

test('the page names the fields a row carries, and the code writes them', () => {
  // The command table's field list is written by hand, so a field added or renamed in
  // widgetRows leaves the page describing a payload the mod no longer sends. The page is
  // read, and each name it offers must be a key the row writes (#1198).
  const row = method('private static JsonArray widgetRows(')
  const fields = [...row.matchAll(/row\.addProperty\("([a-zA-Z]+)"/g)].map(([, name]) => name)
  assert.ok(fields.includes('class'), 'the row writes a class: ' + fields.join(', '))
  const page = readFileSync(path.join(ROOT, 'tools/driver/README.md'), 'utf8')
  const line = page.split('\n').find(entry => entry.startsWith('| `screen` |'))
  assert.ok(line, 'tools/driver/README.md has a screen row in its command table')
  const listed = (line.match(/\(([^)]*)\)/) ?? [, ''])[1].split('/')
  for (const field of listed) {
    assert.ok(fields.includes(field.trim()),
      'the page lists ' + field.trim() + ' and a row does not write it: ' + fields.join(', '))
  }
  for (const field of fields) {
    assert.ok(listed.map(entry => entry.trim()).includes(field),
      'a row writes ' + field + ' and the page does not list it')
  }
})
