// One counter family, read as two sets: the names a metrics literal under src/ declares, and the
// names one row of docs/telemetry.md states, with the lines below it that continue that row (#1186).
//
// Two cases in test/observability/telemetry-doc.test.js asked this question and each answered it
// its own way: one regexed a one-line literal and the row's backticks, the other read a
// multi-line literal with topLevelNames and the page with documentedFields. Two readers of one
// shape disagree about what a field name is, which is the drift test/support/source-scan.js and
// test/support/doc-fields.js exist to stop, and the next counter family copies whichever one it
// reads. So there is one reader here, and the family's prefix is its argument.
//
// The literal is read at its own depth in either layout (literalNames), because one of the two
// literals is written on one line. The page is read from that row and the lines it continues
// (documentedRow) by documentedFields, the parser test/panel/groups.test.js reads the same table
// with, so a name in the Meaning column is not a field and a row continued on a second line would
// still be that row's. `group` is how the page spells the group a field belongs to (`metrics.`,
// `front.`), which is what makes a sibling written as `.resourcePacksHeld` a field of the row above
// it.
//
// What it does not read: a counter the page names outside a table row, and which function raises
// a counter. A guard that parsed prose would be a guard that lies about what it checked
// (test/tooling/product-core-map.test.js). One case per call site asserts the directions, and
// test/tooling/counter-family-shapes.test.js cases this reader on sources written for it.
//
// Not a test file: `mise run test` runs `test/*/*.test.js`, so nothing here runs on its own.

import { literalNames } from './source-scan.js'
import { documentedFields, documentedRow } from './doc-fields.js'

// `source` and `doc` are the two texts. `literal` is the marker that opens the metrics literal
// in `source` (as blockAfter takes it), and `row` is the start of the doc's row. `group` is the
// page's spelling of the group a field belongs to, `prefix` is the family's first word, and `what`
// describes the literal, which is what a throw about it names.
export function counterFamily ({ source, literal, doc, row, group, prefix, what }) {
  const rowText = documentedRow(doc, row)
  if (rowText === null) {
    throw new Error('counter family: ' + row + ' is not a row of the doc, so this family has no row to read')
  }
  return {
    declared: literalNames(source, literal, what).filter(name => name.startsWith(prefix)).sort(),
    named: documentedFields(rowText, group).filter(name => name.startsWith(prefix)).sort()
  }
}
