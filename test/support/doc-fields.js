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
// Not a test file: `mise run test` runs `test/*/*.test.js`, so nothing here runs on its own.

export function documentedFields (doc, marker) {
  const found = []
  let group = null
  for (const line of doc.split('\n')) {
    const cells = line.split('|')
    if (cells.length < 3) continue
    const names = [...(cells[1] ?? '').matchAll(/`([^`]+)`/g)].map(match => match[1])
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
