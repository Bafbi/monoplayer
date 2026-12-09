// One docs/ page's Field column, as field names relative to a group marker (#1127).
//
// A guard that holds a doc's table to the code needs the table's field names and nothing
// else: the Field cell of a row, which is the second cell, so a name in the Meaning column
// with backticks around it is not a field. A row may spell its first field in full and its
// siblings as `.field` (the metrics rows do), and a reader that took only the fully prefixed
// name would hold one field of a row and let the others drop (#833). The group is the first
// name's own prefix, so a sibling is read under the row it belongs to and the next table's
// rows start a group of their own.
//
// One copy, because two guards read the same table in different directions and a parser that
// stops reading a row keeps passing: test/panel/groups.test.js compares the page's projection
// to it, and test/observability/telemetry-doc.test.js compares a record's row to it. The two
// disagreeing about what a field name is would be a guard quiet on one side of a rename.
//
// documentedRow is that reader's other half (#1186): the lines one row's group spans. A guard that
// asks what a row states needs the row and the lines it continues, and neither the whole page (which
// answers a different question) nor one line (which loses a row continued below it).
//
// Not a test file: `mise run test` runs `test/*/*.test.js`, so nothing here runs on its own.

// The first cell's backticked names, which is the Field column and nothing else.
const fieldNames = line => [...((line.split('|')[1]) ?? '').matchAll(/`([^`]+)`/g)].map(match => match[1])

// The lines one row's group spans: the row, and each line below it that opens with a `.field`
// sibling. The first line that spells its own first field in full opens another group, and a line
// with no Field cell ends the table, so the span stops at whichever comes first. Answers null for a
// row the page does not hold, so a caller decides what a missing row means.
export function documentedRow (doc, row) {
  const lines = doc.split('\n')
  const at = lines.findIndex(line => line.startsWith(row))
  if (at === -1) return null
  let last = at
  while (last + 1 < lines.length) {
    const names = fieldNames(lines[last + 1])
    if (names.length === 0 || !names[0].startsWith('.')) break
    last += 1
  }
  return lines.slice(at, last + 1).join('\n')
}

export function documentedFields (doc, marker) {
  const found = []
  let group = null
  for (const line of doc.split('\n')) {
    const cells = line.split('|')
    if (cells.length < 3) continue
    const names = fieldNames(line)
    if (names.length === 0) group = null
    for (const name of names) {
      if (name.startsWith('.')) {
        if (group !== null && group.startsWith(marker)) found.push((group + name.slice(1)).slice(marker.length))
        continue
      }
      const dot = name.indexOf('.')
      group = dot > 0 ? name.slice(0, dot + 1) : null
      if (name.startsWith(marker)) found.push(name.slice(marker.length))
    }
  }
  return [...new Set(found)]
}
