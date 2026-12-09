// The source scans the guard tests share (#764, #847): a block, a declaration, a call, the names a
// block's own depth holds, and the case titles a test file writes. The names are read two ways: a
// line at a time (topLevelNames), and in any layout (literalNames). A guard that reads a source file
// as text imports one of these, and every walk they are built on is private to this module. The
// exports below are the list.
//
// One copy, because a scan that stops matching the file it reads keeps passing. #710's
// rule is that a source scan proves a branch is mentioned and never that it runs; a scan
// whose subject moved proves less than that, and two sets of brace walks over one file
// disagree the day one of them learns a shape the other does not, with nothing red to say
// so. test/tooling/source-scan-home.test.js holds the other direction: a brace walk
// declared in any other file under test/ fails there, read by its shape rather than by a
// name it could spell in advance.
//
// A scan that reads a block or a call throws, naming the byte or the thing it looked for,
// rather than returning a partial read: a case that passes on an empty list is the defect these
// guards exist to catch. A literal that holds no name is the one answer that is [] rather than a
// throw, because a literal can be partial by nature. topLevelNames, literalNames and payloadNames
// each say in their own comment what they do not read, and the two that read a part of one text
// throw for a shape neither can name.
// test/tooling/manifest-reader.js states the same policy for the manifests it reads.
//
// Not a test file: `mise run test` runs `test/*/*.test.js`, so nothing here runs on its own.

// The case titles a test file writes, in source order. A title is a line-anchored `test(` or
// `it(` head, in single quotes, double quotes or a template literal, with a backslash escape
// undone: the three quote styles the tree writes, and `it` is node:test's alias. One reader, because
// two guards asked the same question and the older one answered it with `/^test\('([^']+)'/gm`,
// which truncated every title holding an apostrophe and read a double-quoted title not at all
// (#980).
//
// What it does not read: a head whose title is computed, as `test(CASE[name], …)` is, and a title
// built by concatenation, where it takes the first fragment. Both are openings with no literal
// title to compare, and the case in test/tooling/source-scan-shapes.test.js writes both, so the limit
// is a decision rather than a surprise. It also cannot know it is reading code: a `test(` head inside a multi-line string
// literal, at the start of its own line, reads as a title. No file under test/ writes one.
export function testTitles (source) {
  const head = /^\s*(?:test|it)\s*\(\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`)/gm
  return [...source.matchAll(head)]
    .map(([, single, double, template]) => (single ?? double ?? template).replace(/\\(.)/g, '$1'))
}

// The block whose opening brace is the first one at or after `after`, matched to its
// partner, with where it opens, where it closes, and the text between the two. `what` is
// the thing being read, and it is what a failure names.
export function blockSpan (source, after, what) {
  if (after < 0) throw new Error('source scan: ' + what + ' is not there to open a block after')
  const open = source.indexOf('{', after)
  if (open === -1) throw new Error('source scan: ' + what + ' has no block to open')
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1
    else if (source[i] === '}') {
      depth -= 1
      if (depth === 0) return { open, close: i, body: source.slice(open + 1, i) }
    }
  }
  throw new Error('source scan: the block of ' + what + ' never closes')
}

// The block a marker opens: the first block whose brace is at or after the marker. A marker the
// source does not hold throws, naming it, so a case cannot read a file's first brace by
// accident and then pass.
export function blockAfter (source, marker, what) {
  const at = source.indexOf(marker)
  if (at === -1) throw new Error('source scan: ' + what + ' is not in the source')
  return blockSpan(source, at, what)
}

// The names a block's own depth holds, in source order: a line at that depth that opens
// with `name:` or `name,`, which is a field of a record literal and a shorthand one
// alike. A nested literal contributes its own name and none of its keys, so a field inside
// an object a record carries is not read as a field of the record.
//
// A literal written on one line is one field to this reader, whatever its commas say, and the
// shorthand that closes a multi-line literal carries no comma and is not read. A case that must
// read either reads it with literalNames below, which splits a literal's body and so reads both
// (#861 is the hole this reader keeps).
export function topLevelNames (body) {
  const names = []
  let inner = 0
  for (const line of body.split('\n')) {
    if (inner === 0) {
      const named = line.match(/^\s*([A-Za-z_$][\w$]*)\s*[:,]/)
      if (named !== null) names.push(named[1])
    }
    inner += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length
  }
  return names
}

// The names a literal declares at its own depth, whatever layout the literal is written in:
// `marker` is what opens it, and the fields are the parts its top-level commas separate. A name
// inside an object the literal carries is not one of these, and a value holding a comma is one
// field and not two.
//
// This is the reader for a metrics literal a guard holds to a doc row (#1186). topLevelNames
// answers the same question a line at a time and reads a one-line literal as one field, which its
// own comment states as a limit; two literals under src/ are written on one line, and a guard that
// reads a counter family has to read them. So the names are split here instead, by the loop below
// that payloadNames reads its own payload through.
//
// What it does not read: a spread, a key that is not an identifier, and a brace inside a string.
// Its limits are payloadNames' limits, because it is the same two scans over the same text.
export function literalNames (source, marker, what) {
  return literalFieldNames(cutComments(blockAfter(source, marker, what).body), what)
}

// The field names a block body declares at its own depth: the one read both readers here make. A
// trailing comma and a comment line cut to nothing leave a part that names no field, and a spread
// or a key that is not an identifier is a throw rather than an answer short of the truth.
function literalFieldNames (body, what) {
  const names = []
  for (const part of splitTopLevel(body)) {
    if (part === '') continue
    if (part.startsWith('...')) {
      throw new Error('source scan: ' + what + ' spreads ' + part +
        ', so this reader cannot name the fields it carries. Read them off the object the spread builds, or teach this scan that shape')
    }
    const named = part.match(/^([A-Za-z_$][\w$]*)\s*(?::|$)/)
    if (named === null) {
      throw new Error('source scan: ' + what + ' writes a field this reader cannot name: ' + part +
        '. A quoted key or a method is a name no guard can compare, so write it as an identifier')
    }
    names.push(named[1])
  }
  return names
}

// The names a `log()` call's payload literal holds, at its own depth: the fields the record
// writes. The literal is brace matched inside the argument the call passes, so a payload that spills
// past it is a throw rather than a list taken from whatever follows. It is then split at the commas
// that sit outside brackets, braces and strings.
//
// That split is the whole point: a value holds commas of its own, and a field is not the tail of the
// value before it. `contentType: contentType.slice(0, 100)` is one field, and a reader that splits
// at its every comma reads `100)` as a second one. That name is a spelling no rename reaches, and it
// reached two write records in src/panel/ before #999.
//
// The literal is cut of its comments before both reads below, the brace match and the split,
// because this tree explains a payload's fields in one: `name, reason, // #717 …` is a shape payloads
// under src/ are written in, and a comment's comma would otherwise be read as a field.
//
// It reads the call's second argument, which callSpans already split, rather than the first brace
// after the call opens. callSpans matches `console.log(` as well as the funnel, and the first brace
// there sits inside the string it prints, so scanning the call's text would answer a name from the
// wrong argument.
//
// What it cannot read is a spread, and a key that is not an identifier. `log('pickerVerbRefused',
// { ...fields, ...refusal })` names keys built at run time, and `{ 'a-b': 1 }` names one no guard
// can compare, so each is a throw and not a silent subset. A payload that names no field at all is []
// and not a throw, the way topLevelNames' is: `log('sendClearDialog', {})` is a record with nothing
// to say, and it is legal.
//
// One shape it reads short and does not refuse is a brace inside a string: blockSpan counts
// characters, so `{ reason: 'a } b', puppet: name }` ends at the brace in the string. No payload
// under src/ writes one, and #1037 owns it.
//
// topLevelNames and literalNames are the other readers of a literal's names, and topLevelNames reads
// a line at a time: it exists
// for the multi-line payloads docs/telemetry.md is held against, its own comment says what it does
// not read, and #861 owns the hole there. #999 moved two guards to this reader,
// test/tooling/transparency-skin-fields.test.js and test/panel/record-doc.test.js, and
// test/tooling/source-scan-home.test.js cases its shapes. The guards that still reach a payload
// through topLevelNames, test/observability/telemetry-doc.test.js and
// test/service/spectate.test.js, are #861's to move.
export function payloadNames (call, what) {
  const args = call.args ?? []
  // One event and one payload, which is the shape the funnel takes: a third argument would be a
  // field beside the payload, outside the literal this reader reads.
  if (args.length !== 2) {
    throw new Error('source scan: ' + what + ' passes ' + args.length + ' argument(s), and this reader reads one event and one payload')
  }
  const payload = args[1].trim()
  // The argument has to be the literal and nothing else. A ternary between two literals starts here
  // with its condition, and reading it would answer the fields of one branch and call them the
  // record's: a subset nobody asked for, which is the shape this reader exists to refuse.
  if (!payload.startsWith('{')) {
    throw new Error('source scan: ' + what + ' does not pass a payload literal, so its fields cannot be read here')
  }
  return literalFieldNames(blockSpan(cutComments(payload), 0, what).body, what)
}

// A piece of source with its comments cut out, so neither the brace match nor the comma split reads
// one. A quote is honoured, so a `//` inside a URL is text and not the start of a comment. It is not
// test/tooling/manifest-reader.js's `withoutComments`: that one drops a YAML document's comment
// lines, and this one cuts both comment kinds out of a JavaScript expression.
function cutComments (text) {
  let out = ''
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (quote !== null) {
      out += char
      if (char === '\\') { out += text[i + 1] ?? ''; i += 1 } else if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; out += char; continue }
    if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out += '\n'
      continue
    }
    if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 1
      continue
    }
    out += char
  }
  return out
}

// Every `refuseAndCount({...})` call in the source, as where it starts and the object literal
// it passes. The byte is what lets a failure name one site when two of them pass the same
// reason.
//
// A site spelled around the scan (a space before the object, an alias) is not read, so a
// case that must know every call was read compares this list against the file's own count
// of the helper.
export function countedSites (source) {
  const sites = []
  for (let at = source.indexOf('refuseAndCount({'); at !== -1; at = source.indexOf('refuseAndCount({', at + 1)) {
    sites.push({ at, body: blockSpan(source, at, 'the refusal site at byte ' + at).body })
  }
  return sites
}

// One declaration's body and where its body opens, so a case can assert about the text in
// front of a call rather than about the declaration as a whole. The body is brace matched
// from the brace that closes the parameter list, never from the one a destructured
// parameter opens.
export function signatureSpan (source, signature, what) {
  const at = source.indexOf(signature)
  if (at === -1) throw new Error('source scan: ' + what + ' is not in the source')
  const list = source.indexOf(') {', at)
  if (list === -1) throw new Error('source scan: no body brace for ' + what)
  return blockSpan(source, list + 2, what)
}

// Both modules a case reads declare their functions at two spaces inside a factory, and
// that indent is how they are found: a function moved to another indent is not found, and
// the case fails saying what the scan looked for.
export function functionSpan (source, name) {
  const span = signatureSpan(source, '\n  function ' + name + ' (',
    'the function ' + name + ' declared at two spaces inside a factory')
  return { from: span.open + 1, body: span.body }
}

// The body alone, for a case that reads no offset.
export function functionBody (source, name) {
  return functionSpan(source, name).body
}

// Every call of `name` in the source, by paren matching: where the name starts, where its
// arguments open, where the call closes, and the arguments split at the commas that sit
// outside brackets, braces and strings. The name is matched as a whole word, so a scan for
// `log(` does not read `slog(`.
//
// The extent is read by parens alone, so a `)` inside a string argument ends the call early and
// the arguments after it are not read. That is inherited from the scans this replaces, and no
// case reads a call whose string holds one.
export function callSpans (source, name) {
  const sites = []
  for (const found of source.matchAll(new RegExp('\\b' + name + '\\(', 'g'))) {
    const at = found.index
    const open = at + name.length
    let depth = 0
    let close = -1
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === '(') depth += 1
      else if (source[i] === ')') {
        depth -= 1
        if (depth === 0) { close = i; break }
      }
    }
    if (close === -1) {
      throw new Error('source scan: the ' + name + ' call at byte ' + at + ' never closes its arguments')
    }
    sites.push({ at, open, close, args: splitTopLevel(source.slice(open + 1, close)) })
  }
  return sites
}

// Every `endConfiguration(client, '<reason>', <sentence>)` call in the source, with its
// arguments split: the sentence is the last argument, and it is a call or a property access
// as often as a name.
export function endSites (source) {
  return callSpans(source, 'endConfiguration')
    // The definition, not a call.
    .filter(site => !/function\s+$/.test(source.slice(Math.max(0, site.at - 24), site.at)))
    .map(({ at, args }) => ({ at, args }))
}

// A comma-separated list, split at the commas that sit outside brackets, braces and strings:
// a call's arguments, and the fields of a literal. The second argument of an end is a quoted word as
// often as a concatenation, so a plain split would cut one in two.
function splitTopLevel (text) {
  const parts = []
  let depth = 0
  let quote = null
  let from = 0
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i]
    if (quote !== null) {
      if (char === '\\') i += 1
      else if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"' || char === '`') { quote = char; continue }
    if (char === '(' || char === '{' || char === '[') depth += 1
    else if (char === ')' || char === '}' || char === ']') depth -= 1
    else if (char === ',' && depth === 0) { parts.push(text.slice(from, i).trim()); from = i + 1 }
  }
  parts.push(text.slice(from).trim())
  return parts
}
