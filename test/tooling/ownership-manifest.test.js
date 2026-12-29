// #1242: an executable ownership manifest and boundary lint.
//
// The manifest and its boundary rule live in test/tooling/ownership-manifest.js.
// The manifest names the four privileged operations this first slice covers and
// the one module that may perform each. The rule resolves bindings and fails
// when another file calls, writes or mutates a listed operation, naming the file
// and the operation. These cases hold the rule to the current tree and to
// negative fixtures, including an aliased import and a renamed factory.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Linter } from 'eslint'

import { OWNERSHIP_MANIFEST, createOwnershipRule } from './ownership-manifest.js'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const FIXTURES = 'test/tooling/fixtures/ownership'
const OPERATIONS = [
  'writing a raw frame to a front client',
  'selecting or resetting a body cache',
  'recording or releasing a claim',
  'starting or restoring a move'
]

function sources (dir) {
  return fs.readdirSync(dir, { recursive: true })
    .filter(name => name.endsWith('.js') || name.endsWith('.mjs'))
    .map(name => path.join(dir, name))
}

const linter = new Linter({ configType: 'flat' })
const ruleConfig = [{
  languageOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  plugins: { ownership: { rules: { ownership: createOwnershipRule({ root: ROOT }) } } },
  rules: { 'ownership/ownership': 'error' }
}]

function lintText (relativeFile, text = fs.readFileSync(path.join(ROOT, relativeFile), 'utf8')) {
  return linter.verify(text, ruleConfig, { filename: path.join(ROOT, relativeFile) })
    .filter(message => message.ruleId === 'ownership/ownership')
}

function exportedNamesIn (relativeFile) {
  const names = new Set()
  const collect = {
    create () {
      return {
        Program (node) {
          const add = id => {
            if (id?.type === 'Identifier') names.add(id.name)
          }
          for (const statement of node.body) {
            if (statement.type === 'ExportNamedDeclaration') {
              if (statement.declaration !== null) {
                add(statement.declaration.id)
                for (const declaration of statement.declaration.declarations ?? []) add(declaration.id)
              }
              for (const specifier of statement.specifiers) {
                names.add(specifier.exported.name ?? specifier.exported.value)
              }
            } else if (statement.type === 'ExportDefaultDeclaration') {
              names.add('default')
            }
          }
        }
      }
    }
  }
  linter.verify(fs.readFileSync(path.join(ROOT, relativeFile), 'utf8'),
    [{ languageOptions: { ecmaVersion: 'latest', sourceType: 'module' }, plugins: { collect: { rules: { exports: collect } } }, rules: { 'collect/exports': 'error' } }],
    { filename: path.join(ROOT, relativeFile) })
  return names
}

test('#1242 the manifest names the four operations once, each with one owner module', () => {
  assert.deepEqual(OWNERSHIP_MANIFEST.map(row => row.operation), OPERATIONS,
    'the first slice is exactly the four operations the ticket names')
  assert.equal(new Set(OWNERSHIP_MANIFEST.map(row => row.operation)).size, OWNERSHIP_MANIFEST.length,
    'each operation is one row')
  for (const row of OWNERSHIP_MANIFEST) {
    assert.equal(typeof row.owner, 'string', row.operation + ' names one owner module')
    assert.ok(!row.owner.includes(','), row.operation + ' has one owner module, not a list')
  }
  const declaredLabels = new Set(OWNERSHIP_MANIFEST.flatMap(row =>
    (row.origins ?? []).map(origin => origin.label)))
  const originLabels = new Set()
  for (const row of OWNERSHIP_MANIFEST) {
    assert.ok(fs.existsSync(path.join(ROOT, row.owner)), row.owner + ' exists')
    assert.ok((row.symbols ?? []).length + (row.origins ?? []).length > 0,
      row.operation + ' guards at least one exported symbol or factory origin')
    const exported = exportedNamesIn(row.owner)
    for (const symbol of row.symbols ?? []) {
      assert.ok(exported.has(symbol), row.owner + ' exports ' + symbol + ' for ' + row.operation)
    }
    for (const origin of row.origins ?? []) {
      assert.ok(!originLabels.has(origin.label), 'origin label ' + origin.label + ' is unique across the manifest')
      originLabels.add(origin.label)
      const methods = origin.methods ?? {}
      const properties = origin.properties ?? {}
      assert.ok(Object.keys(methods).length + Object.keys(properties).length > 0,
        origin.label + ' lists the methods or properties it owns')
      for (const [method, produced] of Object.entries(methods)) {
        if (typeof produced !== 'string') continue
        assert.ok(declaredLabels.has(produced),
          origin.label + '.' + method + ' returns declared origin ' + produced)
      }
      for (const [property, produced] of Object.entries(properties)) {
        assert.ok(typeof produced === 'string' && declaredLabels.has(produced),
          origin.label + '.' + property + ' names declared origin ' + produced)
      }
      if (origin.factory === undefined) continue
      assert.ok(fs.existsSync(path.join(ROOT, origin.factory.module)),
        origin.factory.module + ' exists')
      assert.ok(exportedNamesIn(origin.factory.module).has(origin.factory.name),
        origin.factory.module + ' exports ' + origin.factory.name + ' for ' + origin.label)
    }
  }
})

test('#1242 the boundary lint passes on the current tree', () => {
  const offenders = []
  for (const file of sources(path.join(ROOT, 'src'))) {
    const relativeFile = path.relative(ROOT, file).split(path.sep).join('/')
    for (const finding of lintText(relativeFile)) {
      offenders.push(relativeFile + ':' + finding.line + ': ' + finding.message)
    }
  }
  assert.deepEqual(offenders, [], 'a listed operation is performed by another file:\n  ' + offenders.join('\n  '))
})

test('#1242 an aliased import that calls the operation is refused, naming the file and operation', () => {
  const file = FIXTURES + '/aliased-call.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'one finding for the aliased call: ' + JSON.stringify(findings))
  assert.match(findings[0].message, new RegExp(file + ':' + findings[0].line),
    'the finding names the file and line: ' + findings[0].message)
  assert.match(findings[0].message, /writing a raw frame to a front client/,
    'and the operation: ' + findings[0].message)
})

test('#1242 an aliased factory and renamed receiver still resolve to the claim board', () => {
  const file = FIXTURES + '/aliased-factory.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'one finding for the aliased factory call: ' + JSON.stringify(findings))
  assert.match(findings[0].message, new RegExp(file + ':' + findings[0].line))
  assert.match(findings[0].message, /recording or releasing a claim/)
})

test('#1242 a second writer that replaces or calls an operation is refused', () => {
  const writerFile = FIXTURES + '/second-writer.js'
  const writer = lintText(writerFile)
  assert.equal(writer.length, 2, 'both method replacements on the claim board are refused: ' + JSON.stringify(writer))
  for (const finding of writer) {
    assert.match(finding.message, new RegExp(writerFile + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
    assert.match(finding.message, /writes/)
  }

  const memberFile = FIXTURES + '/second-cache-writer.js'
  const member = lintText(memberFile)
  assert.equal(member.length, 2, 'the second module selects and resets: ' + JSON.stringify(member))
  for (const finding of member) {
    assert.match(finding.message, new RegExp(memberFile + ':' + finding.line))
    assert.match(finding.message, /selecting or resetting a body cache/)
  }
})

test('#1242 the audit skips rungs and test doubles but reads the product tree', () => {
  assert.deepEqual(lintText('src/ladder/loopback.js'), [],
    'a rung constructing its own body caches is outside the product boundary')
  assert.deepEqual(lintText('src/legs/fake-legs.js'), [],
    'the fake leg mirroring the claim board is a test double, not a second owner')
  const owners = OWNERSHIP_MANIFEST.map(row => row.owner)
  assert.ok(owners.includes('src/legs/live-front.js'), 'the product owner reads the real front leg')
  assert.ok(owners.includes('src/service/monoplayer.js'), 'and the composition root')
})

test('#1242 a second move writer is refused through an aliased coordinator factory', () => {
  const file = FIXTURES + '/second-move-writer.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 2, 'starting and restoring are both refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /starting or restoring a move/)
  }
})

test('#1242 destructured origin methods are refused, naming the file and operation', () => {
  const file = FIXTURES + '/destructured-calls.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 3, 'the destructured claim and the cache selection and reset are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
  }
  assert.ok(findings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 1)
  assert.ok(findings.filter(finding => /selecting or resetting a body cache/.test(finding.message)).length >= 2)
})

test('#1242 Object.assign mutates an origin and is refused', () => {
  const file = FIXTURES + '/object-assign-mutation.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 2, 'selection plus the Object.assign mutation: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /selecting or resetting a body cache/)
  }
  assert.ok(findings.some(finding => /mutates/.test(finding.message)),
    'the Object.assign call is reported as a mutation: ' + JSON.stringify(findings))
})

test('#1242 service handle properties resolve to their origins', () => {
  const file = FIXTURES + '/handle-calls.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 3, 'the cache, body registry and move coordinator calls are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
  }
  assert.ok(findings.filter(finding => /selecting or resetting a body cache/.test(finding.message)).length >= 2)
  assert.ok(findings.filter(finding => /starting or restoring a move/.test(finding.message)).length >= 1)
})

test('#1242 namespace destructuring reaches the operation for plain symbols and factories', () => {
  const file = FIXTURES + '/namespace-destructure.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 2, 'the destructured raw sink and claim board are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
  }
  assert.ok(findings.filter(finding => /writing a raw frame to a front client/.test(finding.message)).length >= 1)
  assert.ok(findings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 1)
})

test('#1242 a later assignment resolves to the origin and to an aliased operation', () => {
  const file = FIXTURES + '/assigned-origin.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 2, 'the assigned board and assigned alias are both refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
  }
  assert.ok(findings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 1)
  assert.ok(findings.filter(finding => /writing a raw frame to a front client/.test(finding.message)).length >= 1)
})

test('#1242 computed access on an origin or namespace is refused', () => {
  const file = FIXTURES + '/computed-access.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 4, 'the computed call, write and namespace call are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
  }
  assert.ok(findings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 2)
  assert.ok(findings.filter(finding => /starting or restoring a move/.test(finding.message)).length >= 1)
  assert.ok(findings.filter(finding => /writing a raw frame to a front client/.test(finding.message)).length >= 1)
})

test('#1242 destructuring from an origin or namespace resolves and unresolved projections fail closed', () => {
  const origin = FIXTURES + '/destructured-from-origin.js'
  const originFindings = lintText(origin)
  assert.ok(originFindings.length >= 1, 'the destructured origin method is refused: ' + JSON.stringify(originFindings))
  assert.match(originFindings[0].message, new RegExp(origin + ':' + originFindings[0].line))
  assert.match(originFindings[0].message, /recording or releasing a claim/)

  const namespace = FIXTURES + '/destructured-from-namespace.js'
  const namespaceFindings = lintText(namespace)
  assert.ok(namespaceFindings.length >= 1, 'the destructured namespace symbol is refused: ' + JSON.stringify(namespaceFindings))
  assert.match(namespaceFindings[0].message, new RegExp(namespace + ':' + namespaceFindings[0].line))
  assert.match(namespaceFindings[0].message, /writing a raw frame to a front client/)

  const unresolved = FIXTURES + '/destructured-unresolved.js'
  const unresolvedFindings = lintText(unresolved)
  assert.ok(unresolvedFindings.length >= 3, 'known origin and namespace projections fail closed: ' + JSON.stringify(unresolvedFindings))
  for (const finding of unresolvedFindings) {
    assert.match(finding.message, new RegExp(unresolved + ':' + finding.line))
  }
})

test('#1242 storing an existing origin in an object, array or call argument is refused', () => {
  const file = FIXTURES + '/wrapped-existing-origin.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 3, 'the object, array and argument storages are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
  }
  assert.ok(findings.filter(finding => /stores/.test(finding.message)).length >= 3)
})

test('#1242 extracting a guarded origin method on an assignment right-hand side is refused', () => {
  const file = FIXTURES + '/assigned-method-extract.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the assigned method reference is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /recording or releasing a claim/.test(finding.message) &&
    new RegExp(file + ':' + finding.line).test(finding.message)), JSON.stringify(findings))
})

test('#1242 a key reassigned by destructuring fails closed', () => {
  const file = FIXTURES + '/dynamic-key-reassigned.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 2, 'both keyed mutations fail closed: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
    assert.match(finding.message, /(mutates|calls|references)/)
  }
})

test('#1242 computed destructuring resolves static keys and fails closed on a known origin', () => {
  const file = FIXTURES + '/computed-destructuring.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 3, 'static origin, static namespace and dynamic origin are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
  }
  assert.ok(findings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 2)
  assert.ok(findings.filter(finding => /writing a raw frame to a front client/.test(finding.message)).length >= 1)
})

test('#1242 computed and aliased built-in mutation helpers are refused', () => {
  const file = FIXTURES + '/builtin-alias-mutation.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 6, 'all six built-in mutation calls are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /(mutates|calls|references)/)
  }
  assert.ok(findings.some(finding => /recording or releasing a claim/.test(finding.message)))
  const aliasDescription = lintText(FIXTURES + '/builtin-alias-description.js')
  assert.ok(aliasDescription.length >= 1, 'aliases of a guarded helper are findings under default-deny: ' + JSON.stringify(aliasDescription))
})

test('#1242 destructuring from an unrelated receiver is not a finding', () => {
  assert.deepEqual(lintText(FIXTURES + '/unrelated-destructuring.js'), [])
})

test('#1242 aliased Object and Reflect receivers are refused', () => {
  const file = FIXTURES + '/builtin-object-alias.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 4, 'all four aliased receiver calls are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /(mutates|calls|references)/)
  }
  assert.ok(findings.some(finding => /recording or releasing a claim/.test(finding.message)))
})

test('#1242 a locally wrapped origin still resolves through object, array and destructuring projections', () => {
  const file = FIXTURES + '/wrapped-origin.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 4, 'each wrapped origin storage is refused by construction: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
  }
  assert.ok(findings.filter(finding => /stores/.test(finding.message)).length >= 4)
})

test('#1242 an unresolved projection from a wrapper holding an origin fails closed', () => {
  const file = FIXTURES + '/wrapped-origin-unknown.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 2, 'each wrapper holding an origin is refused by construction: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
  }
})

test('#1242 storing an origin into a property after construction is a finding', () => {
  const file = FIXTURES + '/post-assignment-origin.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the property assignment is refused: ' + JSON.stringify(findings))
  assert.match(findings[0].message, new RegExp(file + ':' + findings[0].line))
  assert.match(findings[0].message, /recording or releasing a claim/)
  assert.match(findings[0].message, /stores/)
})

test('#1242 assigning an existing origin to a property after construction is refused', () => {
  const file = FIXTURES + '/post-assignment-existing-origin.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the property assignment of the origin is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /recording or releasing a claim/.test(finding.message) &&
    /stores/.test(finding.message) &&
    new RegExp(file + ':' + finding.line).test(finding.message)), JSON.stringify(findings))
})

test('#1242 a factory result passed as a call argument is refused', () => {
  const file = FIXTURES + '/factory-result-argument.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the factory result argument is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /recording or releasing a claim/.test(finding.message) &&
    /stores/.test(finding.message) &&
    new RegExp(file + ':' + finding.line).test(finding.message)), JSON.stringify(findings))
})

test('#1242 a nested shadow cannot stand in for an approved carrier helper', () => {
  const file = FIXTURES + '/carrier-shadowed-helper.js'
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
  const findings = lintText('src/service/readiness.js', text)
  assert.ok(findings.length >= 1, 'the shadowed carrier helper argument is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /starting or restoring a move/.test(finding.message) &&
    /stores|references/.test(finding.message)), JSON.stringify(findings))
})

test('#1242 an unapproved helper cannot hold a carrier handle', () => {
  const file = FIXTURES + '/carrier-unwrap-argument.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the unapproved carrier argument is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /starting or restoring a move/.test(finding.message) &&
    new RegExp(file + ':' + finding.line).test(finding.message)), JSON.stringify(findings))
})

test('#1242 hiding a carrier handle in a call argument is refused', () => {
  const file = FIXTURES + '/carrier-call-argument.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the carrier argument reference is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /starting or restoring a move/.test(finding.message) &&
    new RegExp(file + ':' + finding.line).test(finding.message)), JSON.stringify(findings))
})

test('#1242 unknown computed access on a carrier handle fails closed', () => {
  const file = FIXTURES + '/carrier-computed-key.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the unresolved carrier key is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /starting or restoring a move/.test(finding.message) &&
    new RegExp(file + ':' + finding.line).test(finding.message)), JSON.stringify(findings))
})

test('#1242 spreading a carrier handle is refused', () => {
  const file = FIXTURES + '/spread-carrier-origin.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the spread carrier is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /starting or restoring a move/.test(finding.message) &&
    new RegExp(file + ':' + finding.line).test(finding.message)), JSON.stringify(findings))
})

test('#1242 spreading an origin binding directly is refused', () => {
  const file = FIXTURES + '/direct-origin-spread.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the direct origin spread is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /recording or releasing a claim/.test(finding.message) &&
    new RegExp(file + ':' + finding.line).test(finding.message)), JSON.stringify(findings))
})

test('#1242 a spread wrapper holding an existing origin is refused', () => {
  const file = FIXTURES + '/spread-wrapper-origin.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the spread wrapper origin is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /recording or releasing a claim/.test(finding.message) &&
    /stores/.test(finding.message) &&
    new RegExp(file + ':' + finding.line).test(finding.message)), JSON.stringify(findings))
})

test('#1242 storing an existing origin through Object.assign is refused', () => {
  const file = FIXTURES + '/object-assign-stored-origin.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the Object.assign source origin is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /recording or releasing a claim/.test(finding.message) &&
    /stores/.test(finding.message) &&
    new RegExp(file + ':' + finding.line).test(finding.message)), JSON.stringify(findings))
})

test('#1242 a multi-valued built-in alias fails closed', () => {
  const file = FIXTURES + '/builtin-multi-alias.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 3, 'all three mutations are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
    assert.match(finding.message, /(mutates|calls|references)/)
  }
})

test('#1242 storing a plain operation symbol in a wrapper is a finding', () => {
  const file = FIXTURES + '/wrapped-operation.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 3, 'the property, assignment and array storage are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /writing a raw frame to a front client/)
    assert.match(finding.message, /(stores|references)/)
  }
})

test('#1242 conditional built-in, operation and factory aliases fail closed', () => {
  const builtinFile = FIXTURES + '/builtin-conditional-alias.js'
  const builtinFindings = lintText(builtinFile)
  assert.ok(builtinFindings.length >= 2, 'both conditional built-in aliases are refused: ' + JSON.stringify(builtinFindings))
  for (const finding of builtinFindings) {
    assert.match(finding.message, new RegExp(builtinFile + ':' + finding.line))
    assert.match(finding.message, /(mutates|calls|references)/)
  }
  assert.ok(builtinFindings.some(finding => /recording or releasing a claim/.test(finding.message)))

  const aliasFile = FIXTURES + '/conditional-alias.js'
  const aliasFindings = lintText(aliasFile)
  assert.ok(aliasFindings.length >= 5, 'all five conditional aliases are refused: ' + JSON.stringify(aliasFindings))
  for (const finding of aliasFindings) {
    assert.match(finding.message, new RegExp(aliasFile + ':' + finding.line))
    assert.match(finding.message, /(calls|references)/)
  }
  assert.ok(aliasFindings.filter(finding => /writing a raw frame to a front client/.test(finding.message)).length >= 2)
  assert.ok(aliasFindings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 3)
})

test('#1242 immediate wrappers resolve to their origin or operation', () => {
  const file = FIXTURES + '/immediate-wrapper.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 2, 'both immediate wrapper projections are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /(calls|references|stores)/)
  }
  assert.ok(findings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 1)
  assert.ok(findings.filter(finding => /writing a raw frame to a front client/.test(finding.message)).length >= 1)
})

test('#1242 an unknown computed key on a guarded built-in fails closed', () => {
  const file = FIXTURES + '/builtin-computed-unknown.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 3, 'all three unknown-key calls are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
    assert.match(finding.message, /(mutates|calls|references)/)
  }
})

test('#1242 call, apply and bind on guarded built-in helpers fail closed', () => {
  const file = FIXTURES + '/builtin-invoke-forms.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 18, 'all invocation forms and fail-closed binds are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /(mutates|calls|references)/)
  }
  assert.ok(findings.filter(finding => /writing a raw frame to a front client/.test(finding.message)).length >= 3)
  assert.ok(findings.filter(finding => /selecting or resetting a body cache/.test(finding.message)).length >= 3)
  assert.ok(findings.filter(finding => /starting or restoring a move/.test(finding.message)).length >= 3)
  assert.ok(findings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 9)
})

test('#1242 spread arguments to guarded built-ins fail closed', () => {
  const file = FIXTURES + '/builtin-spread.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 3, 'all three spread calls are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
    assert.match(finding.message, /(mutates|calls|references)/)
  }
})

test('#1242 call, apply and bind on guarded factories fail closed', () => {
  const file = FIXTURES + '/factory-invoke-forms.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 5, 'all five factory invocation forms are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /calls/)
  }
  assert.ok(findings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 3)
  assert.ok(findings.filter(finding => /selecting or resetting a body cache/.test(finding.message)).length >= 1)
  assert.ok(findings.filter(finding => /starting or restoring a move/.test(finding.message)).length >= 1)
})

test('#1242 Reflect.defineProperty mutates an origin and is refused', () => {
  const file = FIXTURES + '/reflect-define-property.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 3, 'all three defineProperty calls are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
    assert.match(finding.message, /(mutates|calls|references)/)
  }
})

test('#1242 conditional apply arrays on guarded helpers fail closed', () => {
  const file = FIXTURES + '/builtin-apply-conditional.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 2, 'both conditional apply calls are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
    assert.match(finding.message, /(mutates|calls|references)/)
  }
})

test('#1242 a mutation helper checks every possible target origin', () => {
  const file = FIXTURES + '/multi-origin-mutation.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 3, 'all three conditional-target mutations are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
  }
  assert.ok(findings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 3,
    'the claim target is checked: ' + JSON.stringify(findings))
})

test('#1242 an owned origin does not hide a later matching origin in a mutation helper', () => {
  const file = FIXTURES + '/multi-origin-owner.js'
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
  const findings = lintText('src/service/monoplayer.js', text)
  assert.ok(findings.length >= 1, 'the claim-board mutation is reported despite the move owner: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /recording or releasing a claim/.test(finding.message) &&
    /mutates/.test(finding.message)), JSON.stringify(findings))
})

test('#1242 re-exporting a guarded factory is refused even from an owner file', () => {
  const file = FIXTURES + '/reexport-from-owner.js'
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
  const findings = lintText('src/legs/live-front.js', text)
  assert.ok(findings.length >= 1, 'the forwarded factory is refused from the owner file: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /recording or releasing a claim/.test(finding.message) &&
    /re-exports/.test(finding.message)), JSON.stringify(findings))
})

test('#1242 an owner file cannot locally re-export an imported guarded factory', () => {
  const file = FIXTURES + '/reexport-local-from-owner.js'
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
  const findings = lintText('src/legs/live-front.js', text)
  assert.ok(findings.length >= 1, 'the local factory re-export is refused from the owner file: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /recording or releasing a claim/.test(finding.message) &&
    /re-exports/.test(finding.message)), JSON.stringify(findings))
})

test('#1242 an owner file cannot export a guarded factory by declaration or default export', () => {
  for (const fixture of [
    'reexport-export-declaration-from-owner.js',
    'reexport-default-from-owner.js',
    'reexport-namespace-from-owner.js'
  ]) {
    const file = FIXTURES + '/' + fixture
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8')
    const findings = lintText('src/legs/live-front.js', text)
    assert.ok(findings.length >= 1, fixture + ' is refused from the owner file: ' + JSON.stringify(findings))
    assert.ok(findings.some(finding =>
      /recording or releasing a claim/.test(finding.message)), JSON.stringify(findings))
  }
})

test('#1242 re-exporting guarded symbols and factories is refused', () => {
  const file = FIXTURES + '/reexport.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 3, 'the named and star re-exports are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /re-exports/)
  }
  assert.ok(findings.filter(finding => /writing a raw frame to a front client/.test(finding.message)).length >= 1)
  assert.ok(findings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 1)
  assert.ok(findings.filter(finding => /selecting or resetting a body cache/.test(finding.message)).length >= 1)
})

test('#1242 default-deny refuses computed helper and factory invocation references', () => {
  const file = FIXTURES + '/computed-invocation.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 2, 'both computed invocations are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
  }
})

test('#1242 default-deny checks every conditional origin branch', () => {
  const file = FIXTURES + '/conditional-branch.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the conditional receiver reaching begin is refused: ' + JSON.stringify(findings))
  assert.ok(findings.some(finding =>
    /starting or restoring a move/.test(finding.message) &&
    new RegExp(file + ':' + finding.line).test(finding.message)), JSON.stringify(findings))
})

test('#1242 namespace aliases resolve to the operation and its factory', () => {
  const file = FIXTURES + '/namespace-alias.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 2, 'the aliased namespace sink and claim factory are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(file + ':' + finding.line))
  }
  assert.ok(findings.filter(finding => /writing a raw frame to a front client/.test(finding.message)).length >= 1)
  assert.ok(findings.filter(finding => /recording or releasing a claim/.test(finding.message)).length >= 1)
})

test('#1242 a later destructuring assignment resolves to the factory origin', () => {
  const file = FIXTURES + '/destructured-assignment.js'
  const findings = lintText(file)
  assert.ok(findings.length >= 1, 'the assigned board is refused: ' + JSON.stringify(findings))
  assert.match(findings[0].message, new RegExp(file + ':' + findings[0].line))
  assert.match(findings[0].message, /recording or releasing a claim/)
})

test('#1242 dynamic keys resolve when known and fail closed when unknown', () => {
  const keyed = FIXTURES + '/dynamic-key.js'
  const findings = lintText(keyed)
  assert.ok(findings.length >= 2, 'both named-key mutations are refused: ' + JSON.stringify(findings))
  for (const finding of findings) {
    assert.match(finding.message, new RegExp(keyed + ':' + finding.line))
    assert.match(finding.message, /recording or releasing a claim/)
    assert.match(finding.message, /(mutates|calls|references)/)
  }

  const unknown = FIXTURES + '/dynamic-key-unknown.js'
  const unknownFindings = lintText(unknown)
  assert.ok(unknownFindings.length >= 2, 'both unknown-key mutations fail closed: ' + JSON.stringify(unknownFindings))
  for (const finding of unknownFindings) {
    assert.match(finding.message, /recording or releasing a claim/)
    assert.match(finding.message, /(mutates|calls|references)/)
  }

  assert.deepEqual(lintText(FIXTURES + '/dynamic-key-description.js'), [],
    'a named non-method key is not a claim mutation')
})

test('#1242 unlisted Object.assign keys and a shadowed Object are not mutations', () => {
  assert.deepEqual(lintText(FIXTURES + '/object-assign-description.js'), [],
    'an unlisted property does not mutate the claim or release method')
  const shadowed = lintText(FIXTURES + '/shadowed-object.js')
  assert.ok(shadowed.every(finding => !/mutates/.test(finding.message)),
    'a local Object binding is not the built-in Object.assign mutation: ' + JSON.stringify(shadowed))
})

test('#1242 unrelated reset, release, fail and backend writeRaw calls are not findings', () => {
  assert.deepEqual(lintText(FIXTURES + '/clean-collisions.js'), [],
    'resolution, not member-name matching, decides whether a call is the listed operation')
})
