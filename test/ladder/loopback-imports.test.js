// The offline rung imports no other rung (#994).
//
// The header of src/ladder/loopback.js promises "No auth, no .secrets, loopback only", and
// its import list is what keeps the promise: importing a module runs its module scope, so a
// program imported beside it brings its own graph. #954 reused `recordAttachCut` from
// src/ladder/online.js rather than writing a second reader, which was the right call, and it
// put the custody modules that rung loads on the offline rung's load path: a module-scope
// throw in any of them breaks the loopback, and so `mise run check`, from a change nobody
// connects to it. The reader moved to src/core/attach-cut.js (#994), where both lanes call
// it, and this case is what stops the edge from coming back.
//
// A rung's entry point is a module under src/ladder/ that runs itself, and the CLI guard is
// what makes one: `import.meta.url === pathToFileURL(process.argv[1]).href`. The tree is the
// list, because a hand-kept one rots. next-rung.js spells the guard too and runs no rung of
// its own, which costs nothing here: it prints the hint when one fails, and no rung's entry
// imports it.
//
// This case is the loopback's rather than a ban on every rung. client-parity.js imports
// src/ladder/observer-baseline.js on purpose, because the direct baseline join is half of
// the report it compares, and both of those lanes load custody already. The loopback is the
// lane whose promise the edge breaks.
//
// What it reads is the loopback's direct imports of its own directory, in every spelling
// that lands there: `./online.js` and `../ladder/online.js` are one file. A chain through a
// third module is outside it, and one home for the comment filter and the import reader
// alike is #862's ticket; this file keeps its lines until that lands.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DIR = 'src/ladder'
const RUNG = DIR + '/loopback.js'
const read = name => fs.readFileSync(path.join(ROOT, name), 'utf8')

// The CLI guard, in the spelling every entry point under src/ladder/ gives it.
const RUNS_ITSELF = /import\.meta\.url\s*===\s*pathToFileURL\(process\.argv\[1\]\)\.href/

// A comment is not an import: a module that explains why it reaches no sibling wires nothing.
const code = source => source.split('\n')
  .filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line))
  .join('\n')

// The sibling modules a file imports: a static import and a side-effect import, each of a
// relative specifier that resolves inside src/ladder/. A dynamic import is read too, because
// it loads the module just as surely.
function siblings (source) {
  const specs = [
    ...code(source).matchAll(/\bfrom\s*'([^']+)'/g),
    ...code(source).matchAll(/^\s*import\s+'([^']+)'/gm),
    ...code(source).matchAll(/\bimport\(\s*'([^']+)'\s*\)/g)
  ].map(match => match[1])
    .filter(specifier => specifier.startsWith('.'))
  return [...new Set(specs)]
    .map(specifier => path.posix.normalize(path.posix.join(DIR, specifier)))
    .filter(file => file.startsWith(DIR + '/') && file !== RUNG)
    .filter(file => fs.existsSync(path.join(ROOT, file)))
}

test('#994 the offline rung imports no other rung', () => {
  // The pattern is a spelling, so it is held to a file that spells it: a tree that respelled
  // its guard would leave this case reading no rung at all and passing anyway.
  const entries = fs.readdirSync(path.join(ROOT, DIR))
    .filter(name => name.endsWith('.js'))
    .filter(name => RUNS_ITSELF.test(code(read(DIR + '/' + name))))
  assert.ok(entries.length > 0,
    'no module under ' + DIR + ' matches the CLI guard this case reads rungs by, so the ' +
    'pattern and the tree disagree and every answer below is empty: the guard is spelled ' +
    'import.meta.url === pathToFileURL(process.argv[1]).href')

  const imported = siblings(read(RUNG))
  assert.ok(imported.length > 0,
    RUNG + ' imports no sibling module at all, so a scan that found none would pass on a ' +
    'rule that counted nothing: this case has to see the directory it walks')

  const rungs = imported.filter(file => RUNS_ITSELF.test(code(read(file))))
  assert.deepEqual(rungs, [],
    RUNG + ' imports ' + rungs.join(', ') + '. Importing a rung runs its module scope, and ' +
    'a rung brings its own graph: the online rung loads the custody modules, and the offline ' +
    'rung promises no auth and no .secrets. A rule two rungs share lives where neither owns ' +
    'it, and src/core/ holds the ones this tree moved (#994); a rule that needs no rung, like ' +
    'the parity comparators, lives in a module under ' + DIR + '/ that runs nothing')
})
