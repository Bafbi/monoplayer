// #1242: the privileged operations, the one module that may perform each, and
// the boundary rule that holds other files to it.
//
// Each row names an operation, its sole owner module, and the handles the owner
// performs it through today. A later seam tightens the table as ownership moves.
//
// The boundary rule reads the AST and the scope graph ESLint builds. It reports
// calls, writes and mutations outside the owner, and it defaults to refusing
// references to guarded operation symbols, guarded factories and guarded
// Reflect/Object helpers. A direct call or a direct property of an approved
// handle is the narrow allowance; aliases, wrappers, spreads, .call/.apply/.bind,
// computed access and multi-valued expressions are findings by construction.
// The message names the file and the operation.
//
// Plain symbols are exports of the owner module that another module can import.
// An origin names an object a factory exports. Methods of that origin reach the
// object's state, and a method mapping names the origin of the value it returns.
// For example, createBodyCaches() returns a body-cache registry. Its cacheFor()
// returns the body's state cache, and that cache's reset() resets it.
//
// The rule reads product source under src/ and the fixture directory. It skips
// the exclusions listed below.
//
// The limit is intra-file. The rule cannot know the origin of an object handed
// in as a parameter without interprocedural analysis. Computed access and
// destructuring still resolve when the key is static; an unresolved key fails
// closed on a known origin, namespace or guarded built-in.
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const posixPath = value => value.split(path.sep).join('/')

// The product modules the ownership boundary covers. Rungs, the driver, the
// testbed and the frozen spike are tools or tests, and the fake legs are test
// doubles under src/ that mirror the real legs' interfaces on purpose.
const OWNERSHIP_SKIP = [
  /^src\/ladder\//,
  /^src\/driver\//,
  /^src\/testbed\//,
  /^src\/spike\//,
  /^src\/legs\/fake-[^/]*\.js$/
]

export const OWNERSHIP_MANIFEST = Object.freeze([
  Object.freeze({
    operation: 'writing a raw frame to a front client',
    owner: 'src/legs/live-front.js',
    symbols: Object.freeze([
      'emitCheckedRaw'
    ])
  }),
  Object.freeze({
    operation: 'selecting or resetting a body cache',
    owner: 'src/service/monoplayer.js',
    origins: Object.freeze([
      Object.freeze({
        label: 'body-cache-registry',
        factory: Object.freeze({
          module: 'src/core/body-caches.js',
          name: 'createBodyCaches'
        }),
        methods: Object.freeze({
          cacheFor: 'body-cache'
        })
      }),
      Object.freeze({
        label: 'body-cache',
        methods: Object.freeze({
          reset: null
        })
      })
    ])
  }),
  Object.freeze({
    operation: 'recording or releasing a claim',
    owner: 'src/legs/live-front.js',
    origins: Object.freeze([
      Object.freeze({
        label: 'claim-board',
        factory: Object.freeze({
          module: 'src/core/claims.js',
          name: 'createClaims'
        }),
        methods: Object.freeze({
          claim: null,
          release: null
        })
      })
    ])
  }),
  Object.freeze({
    operation: 'starting or restoring a move',
    owner: 'src/service/monoplayer.js',
    origins: Object.freeze([
      Object.freeze({
        label: 'move-coordinator',
        factory: Object.freeze({
          module: 'src/core/transfer.js',
          name: 'createTransfer'
        }),
        methods: Object.freeze({
          begin: null,
          fail: null,
          claimRestore: null
        })
      }),
      Object.freeze({
        label: 'core-handle',
        factory: Object.freeze({
          module: 'src/service/monoplayer.js',
          name: 'createMonoplayer'
        }),
        properties: Object.freeze({
          cache: 'body-cache',
          bodies: 'body-cache-registry',
          move: 'move-coordinator'
        })
      })
    ])
  })
])

export function createOwnershipRule ({ root = ROOT } = {}) {
  const manifest = OWNERSHIP_MANIFEST
  const plainTargets = manifest.flatMap(entry =>
    (entry.symbols ?? []).map(symbol => ({ symbol, entry })))
  const originDefs = new Map()
  for (const entry of manifest) {
    for (const origin of entry.origins ?? []) originDefs.set(origin.label, { ...origin, entry })
  }
  const factoryIndex = [...originDefs.values()]
    .filter(origin => origin.factory !== undefined)
    .map(origin => ({
      module: origin.factory.module,
      name: origin.factory.name,
      label: origin.label
    }))
  const guardedHelperKeys = new Map([
    ['Object', new Set(['assign', 'defineProperty', 'defineProperties'])],
    ['Reflect', new Set(['set', 'defineProperty'])]
  ])
  const CARRIER_OPTION_HELPERS = Object.freeze([
    Object.freeze({ module: 'src/service/readiness.js', name: 'waitForReady' }),
    Object.freeze({ module: 'src/service/start-live.js', name: 'createReconnectHandler' }),
    Object.freeze({ module: 'src/service/start-live.js', name: 'runTeardown' }),
    Object.freeze({ module: 'src/service/start-live.js', name: 'runForever' })
  ])
  const moduleEntries = module => manifest.filter(entry =>
    entry.owner === module ||
    (entry.origins ?? []).some(origin => origin.factory?.module === module))

  return {
    meta: {
      type: 'problem',
      docs: { description: 'a privileged operation is performed only by its owner module' },
      schema: []
    },
    create (context) {
      const filename = context.filename
      const file = posixPath(path.relative(root, filename))
      if (file.startsWith('src/') && OWNERSHIP_SKIP.some(pattern => pattern.test(file))) return {}
      if (!file.startsWith('src/') && !file.startsWith('test/tooling/fixtures/')) return {}

      const sourceCode = context.sourceCode
      const lineOf = node => sourceCode.getLocFromIndex(node.range[0]).line
      const report = (node, entry, symbol, verb, force = false) => {
        if (file === entry.owner && !force) return
        context.report({
          node,
          message: 'ownership: ' + file + ':' + lineOf(node) + ' ' + verb + ' the privileged operation "' +
            entry.operation + '", owned by ' + entry.owner + ' (' + symbol + ')'
        })
      }

      const resolveModule = source => {
        if (typeof source !== 'string' || !source.startsWith('.')) return null
        return posixPath(path.relative(root, path.resolve(path.dirname(filename), source)))
      }
      const variableFor = identifier => {
        let scope = sourceCode.getScope(identifier)
        while (scope) {
          const variable = scope.set.get(identifier.name)
          if (variable) return variable
          scope = scope.upper
        }
        return null
      }
      const importInfoOfVariable = variable => {
        for (const def of variable.defs) {
          if (def.type !== 'ImportBinding') continue
          const spec = def.node
          const module = resolveModule(def.parent?.source?.value)
          if (module === null) continue
          if (spec.type === 'ImportNamespaceSpecifier') {
            return moduleEntries(module).length === 0 ? null : { kind: 'namespace', module }
          }
          const imported = spec.type === 'ImportDefaultSpecifier'
            ? 'default'
            : spec.imported?.name ?? spec.imported?.value ?? null
          if (imported === null) continue
          const target = plainTargets.find(item =>
            item.entry.owner === module && item.symbol === imported)
          if (target !== undefined) return { kind: 'operation', target }
          const factory = factoryIndex.find(item =>
            item.module === module && item.name === imported)
          if (factory !== undefined) {
            const def = originDefs.get(factory.label)
            if (def !== undefined) return { kind: 'factory', def }
          }
        }
        return null
      }
      const variableValues = variable => {
        const values = []
        for (const def of variable.defs) {
          if (def.type !== 'Variable') continue
          if (def.node?.id?.type === 'Identifier' && def.node.init) values.push(def.node.init)
        }
        for (const reference of variable.references) {
          if (!reference.isWrite()) continue
          const id = reference.identifier
          if (id.parent?.type === 'AssignmentExpression' && id.parent.left === id) {
            values.push(id.parent.right)
          }
        }
        return values
      }
      const expressionKey = (expression, seen = new Set()) => {
        if (expression === null || expression === undefined) return null
        if (expression.type === 'ChainExpression') return expressionKey(expression.expression, seen)
        if (expression.type === 'Literal') return expression.value === null ? null : String(expression.value)
        if (expression.type === 'TemplateLiteral' && expression.expressions.length === 0) {
          return expression.quasis[0].value.cooked ?? null
        }
        if (expression.type === 'BinaryExpression' && expression.operator === '+') {
          const left = expressionKey(expression.left, seen)
          const right = expressionKey(expression.right, seen)
          return left !== null && right !== null ? left + right : null
        }
        if (expression.type !== 'Identifier') return null
        const variable = variableFor(expression)
        if (variable === null || seen.has(variable)) return null
        if (variable.references.some(reference =>
          reference.isWrite() && reference.identifier.parent?.type !== 'VariableDeclarator')) return null
        const nextSeen = new Set(seen)
        nextSeen.add(variable)
        const keys = new Set()
        for (const def of variable.defs) {
          if (def.type !== 'Variable' || def.node?.id?.type !== 'Identifier' || !def.node.init) {
            return null
          }
          const key = expressionKey(def.node.init, nextSeen)
          if (key === null) return null
          keys.add(key)
        }
        return keys.size === 1 ? [...keys][0] : null
      }
      const memberPropertyKey = node => node.computed
        ? expressionKey(node.property)
        : node.property?.type === 'Identifier' ? node.property.name : null
      const isDirectCallCallee = node =>
        node?.parent?.type === 'CallExpression' && node.parent.callee === node
      const isDirectCallNoSpread = node =>
        isDirectCallCallee(node) &&
        !node.parent.arguments.some(arg => arg.type === 'SpreadElement')
      const isDirectGlobalBuiltin = (node, name) => {
        if (node?.type !== 'Identifier' || node.name !== name) return false
        const variable = variableFor(node)
        return variable === null || variable.defs.length === 0
      }
      const builtinObjectNames = (expression, seen = new Set()) => {
        const names = new Set()
        if (expression === null || expression === undefined) return names
        if (expression.type === 'ChainExpression') return builtinObjectNames(expression.expression, seen)
        if (expression.type === 'ConditionalExpression') {
          for (const branch of [expression.consequent, expression.alternate]) {
            for (const name of builtinObjectNames(branch, seen)) names.add(name)
          }
          return names
        }
        if (expression.type === 'LogicalExpression') {
          for (const branch of [expression.left, expression.right]) {
            for (const name of builtinObjectNames(branch, seen)) names.add(name)
          }
          return names
        }
        if (expression.type !== 'Identifier') return names
        const variable = variableFor(expression)
        if (variable === null || variable.defs.length === 0) {
          if (expression.name === 'Object' || expression.name === 'Reflect') names.add(expression.name)
          return names
        }
        if (seen.has(variable)) return names
        const nextSeen = new Set(seen)
        nextSeen.add(variable)
        for (const value of variableValues(variable)) {
          for (const name of builtinObjectNames(value, nextSeen)) names.add(name)
        }
        return names
      }
      const namespaceOfExpression = expression => {
        if (expression?.type !== 'Identifier') return null
        const variable = variableFor(expression)
        if (variable === null) return null
        const info = importInfoOfVariable(variable)
        return info?.kind === 'namespace' ? info : null
      }
      const factoryLabelOfCallee = callee => {
        if (callee === null || callee === undefined) return null
        if (callee.type === 'ChainExpression') return factoryLabelOfCallee(callee.expression)
        if (callee.type === 'Identifier') {
          const variable = variableFor(callee)
          if (variable === null) return null
          const info = importInfoOfVariable(variable)
          return info?.kind === 'factory' ? info.def.label : null
        }
        if (callee.type !== 'MemberExpression') return null
        const namespace = namespaceOfExpression(callee.object)
        if (namespace === null) return null
        const key = memberPropertyKey(callee)
        if (key === null) return null
        const factory = factoryIndex.find(item =>
          item.module === namespace.module && item.name === key)
        return factory === undefined ? null : factory.label
      }
      const localReference = node => {
        if (node?.type === 'ChainExpression') return localReference(node.expression)
        if (node?.type === 'Identifier') return { base: node, path: [] }
        if (node?.type !== 'MemberExpression') return null
        const key = memberPropertyKey(node)
        if (key === null) return null
        const inner = localReference(node.object)
        return inner === null ? null : { base: inner.base, path: [...inner.path, key] }
      }
      const projectValue = (value, path) => {
        let current = value
        for (const segment of path) {
          if (current?.type === 'ObjectExpression') {
            let found = null
            for (const property of current.properties) {
              if (property.type !== 'Property') return null
              const key = property.computed
                ? expressionKey(property.key)
                : property.key?.type === 'Identifier'
                  ? property.key.name
                  : property.key?.type === 'Literal' ? String(property.key.value) : null
              if (key === segment) {
                found = property.value
                break
              }
            }
            if (found === null) return null
            current = found
            continue
          }
          if (current?.type === 'ArrayExpression') {
            if (typeof segment !== 'string' || !/^\d+$/.test(segment)) return null
            const element = current.elements[Number(segment)]
            if (!element || element.type === 'SpreadElement') return null
            current = element
            continue
          }
          return null
        }
        return current
      }
      const originAll = (expression, seen = new Set()) => {
        const origins = new Set()
        if (expression === null || expression === undefined) return origins
        if (expression.type === 'ChainExpression') return originAll(expression.expression, seen)
        if (expression.type === 'Identifier') {
          const variable = variableFor(expression)
          if (variable === null || seen.has(variable)) return origins
          const nextSeen = new Set(seen)
          nextSeen.add(variable)
          for (const value of variableValues(variable)) {
            for (const origin of originAll(value, nextSeen)) origins.add(origin)
          }
          return origins
        }
        if (expression.type === 'CallExpression') {
          const label = factoryLabelOfCallee(expression.callee)
          if (label !== null) origins.add(label)
          if (expression.callee.type === 'MemberExpression') {
            const key = memberPropertyKey(expression.callee)
            if (key !== null) {
              for (const receiver of originAll(expression.callee.object, seen)) {
                const produced = originDefs.get(receiver)?.methods?.[key]
                if (typeof produced === 'string') origins.add(produced)
              }
            }
          }
          return origins
        }
        if (expression.type === 'MemberExpression') {
          const key = memberPropertyKey(expression)
          if (key === null) return origins
          for (const receiver of originAll(expression.object, seen)) {
            const produced = originDefs.get(receiver)?.properties?.[key]
            if (typeof produced === 'string') origins.add(produced)
          }
          const ref = localReference(expression)
          if (ref !== null && ref.path.length > 0) {
            const variable = variableFor(ref.base)
            if (variable !== null && !seen.has(variable)) {
              const nextSeen = new Set(seen)
              nextSeen.add(variable)
              for (const value of variableValues(variable)) {
                const projected = projectValue(value, ref.path)
                if (projected === null) continue
                for (const origin of originAll(projected, nextSeen)) origins.add(origin)
              }
            }
          }
          return origins
        }
        if (expression.type === 'ConditionalExpression') {
          for (const branch of [expression.consequent, expression.alternate]) {
            for (const origin of originAll(branch, seen)) origins.add(origin)
          }
          return origins
        }
        if (expression.type === 'LogicalExpression') {
          for (const branch of [expression.left, expression.right]) {
            for (const origin of originAll(branch, seen)) origins.add(origin)
          }
          return origins
        }
        if (expression.type === 'SequenceExpression') {
          const last = expression.expressions[expression.expressions.length - 1]
          return last === undefined ? origins : originAll(last, seen)
        }
        return origins
      }
      const isStoredWrapper = wrapper => {
        let current = wrapper
        let sawWrapper = wrapper.type === 'ObjectExpression' || wrapper.type === 'ArrayExpression'
        while (current.parent) {
          const parent = current.parent
          if (parent.type === 'SpreadElement' && parent.argument === current) {
            current = parent
            continue
          }
          if (parent.type === 'ObjectExpression' || parent.type === 'ArrayExpression') {
            const children = parent.type === 'ObjectExpression' ? parent.properties : parent.elements
            if (children.includes(current)) {
              current = parent
              sawWrapper = true
              continue
            }
          }
          if (parent.type === 'Property' && parent.value === current) {
            current = parent
            continue
          }
          break
        }
        if (!sawWrapper) return false
        if (current.parent?.type === 'VariableDeclarator' && current.parent.init === current) return true
        if (current.parent?.type === 'AssignmentExpression' && current.parent.right === current &&
          current.parent.left.type !== 'ObjectPattern' && current.parent.left.type !== 'ArrayPattern') {
          return true
        }
        return false
      }
      const reportStoredOrigin = (node, expression, verb = 'stores') => {
        for (const origin of originAll(expression)) {
          const def = originDefs.get(origin)
          if (def !== undefined) report(node, def.entry, def.label, verb)
        }
      }
      const guardedHelperNames = new Set(
        [...guardedHelperKeys.values()].flatMap(set => [...set]))
      const directHelperCallOfExpression = (expression, seen = new Set()) => {
        if (expression === null || expression === undefined) return null
        if (expression.type === 'ChainExpression') {
          return directHelperCallOfExpression(expression.expression, seen)
        }
        if (expression.type === 'Identifier') {
          const variable = variableFor(expression)
          if (variable === null || seen.has(variable)) return null
          const nextSeen = new Set(seen)
          nextSeen.add(variable)
          for (const value of variableValues(variable)) {
            const result = directHelperCallOfExpression(value, nextSeen)
            if (result !== null) return result
          }
          return null
        }
        if (expression.type !== 'MemberExpression') return null
        const key = memberPropertyKey(expression)
        if (key === null) return null
        for (const name of builtinObjectNames(expression.object)) {
          if (guardedHelperKeys.get(name)?.has(key) === true) return { name, key }
        }
        return null
      }
      const originsDeep = (expression, seen = new Set()) => {
        const origins = new Set()
        const add = (node, visited) => {
          if (node === null || node === undefined) return
          if (node.type === 'SpreadElement') {
            add(node.argument, visited)
            return
          }
          if (node.type === 'ArrayExpression') {
            for (const element of node.elements) add(element, visited)
            return
          }
          if (node.type === 'ObjectExpression') {
            for (const property of node.properties) {
              add(property.type === 'SpreadElement' ? property.argument : property.value, visited)
            }
            return
          }
          if (node.type === 'ConditionalExpression') {
            add(node.consequent, visited)
            add(node.alternate, visited)
            return
          }
          if (node.type === 'LogicalExpression') {
            add(node.left, visited)
            add(node.right, visited)
            return
          }
          if (node.type === 'SequenceExpression') {
            add(node.expressions[node.expressions.length - 1], visited)
            return
          }
          for (const origin of originAll(node, visited)) origins.add(origin)
          if (node.type === 'Identifier') {
            const variable = variableFor(node)
            if (variable === null || visited.has(variable)) return
            const nextVisited = new Set(visited)
            nextVisited.add(variable)
            for (const value of variableValues(variable)) add(value, nextVisited)
          }
        }
        add(expression, seen)
        return origins
      }
      const isGuardedHelperLike = (expression, seen = new Set()) => {
        if (expression === null || expression === undefined) return false
        if (expression.type === 'ChainExpression') return isGuardedHelperLike(expression.expression, seen)
        if (expression.type === 'ConditionalExpression') {
          return isGuardedHelperLike(expression.consequent, seen) ||
            isGuardedHelperLike(expression.alternate, seen)
        }
        if (expression.type === 'LogicalExpression') {
          return isGuardedHelperLike(expression.left, seen) ||
            isGuardedHelperLike(expression.right, seen)
        }
        if (expression.type === 'SequenceExpression') {
          const last = expression.expressions[expression.expressions.length - 1]
          return last !== undefined && isGuardedHelperLike(last, seen)
        }
        if (expression.type === 'CallExpression') {
          return isGuardedHelperLike(expression.callee, seen)
        }
        if (expression.type === 'Identifier') {
          const variable = variableFor(expression)
          if (variable === null || seen.has(variable)) return false
          const nextSeen = new Set(seen)
          nextSeen.add(variable)
          for (const value of variableValues(variable)) {
            if (isGuardedHelperLike(value, nextSeen)) return true
          }
          return false
        }
        if (expression.type !== 'MemberExpression') return false
        const key = memberPropertyKey(expression)
        if (key !== null && guardedHelperNames.has(key)) return true
        if (key !== null && (key === 'call' || key === 'apply' || key === 'bind')) {
          return isGuardedHelperLike(expression.object, seen)
        }
        return builtinObjectNames(expression.object).size > 0 || expression.computed
      }
      const originMember = node => {
        if (node?.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') return null
        for (const origin of originAll(node.object)) {
          const def = originDefs.get(origin)
          if (def?.methods && Object.hasOwn(def.methods, node.property.name)) {
            return { def, method: node.property.name }
          }
        }
        return null
      }
      const reportOrigin = (node, verb) => {
        if (node?.type !== 'MemberExpression') return
        if (node.computed) {
          const key = memberPropertyKey(node)
          for (const origin of originAll(node.object)) {
            const def = originDefs.get(origin)
            if (def?.methods) report(node, def.entry, def.label + '.' + (key ?? '[...]'), verb)
          }
          return
        }
        const member = originMember(node)
        if (member !== null) report(node, member.def.entry, member.def.label + '.' + member.method, verb)
      }
      const entriesFromExpressions = expressions => {
        const origins = new Set()
        const add = expression => {
          if (expression === null || expression === undefined) return
          if (expression.type === 'SpreadElement') {
            add(expression.argument)
            return
          }
          if (expression.type === 'ArrayExpression') {
            for (const element of expression.elements) add(element)
            return
          }
          if (expression.type === 'ObjectExpression') {
            for (const property of expression.properties) {
              add(property.type === 'SpreadElement' ? property.argument : property.value)
            }
            return
          }
          if (expression.type === 'ConditionalExpression') {
            add(expression.consequent)
            add(expression.alternate)
            return
          }
          if (expression.type === 'LogicalExpression') {
            add(expression.left)
            add(expression.right)
            return
          }
          if (expression.type === 'SequenceExpression') {
            add(expression.expressions[expression.expressions.length - 1])
            return
          }
          for (const origin of originAll(expression)) origins.add(origin)
        }
        for (const expression of expressions) add(expression)
        const entries = new Map()
        for (const origin of origins) {
          const def = originDefs.get(origin)
          if (def !== undefined) {
            entries.set(def.entry.operation + '|' + def.label, { entry: def.entry, symbol: def.label })
          }
        }
        if (entries.size === 0) {
          for (const entry of manifest) {
            entries.set(entry.operation + '|' + entry.owner, { entry, symbol: entry.owner })
          }
        }
        return [...entries.values()]
      }
      const enclosingCallArguments = node => {
        let current = node
        while (current.parent && current.parent.type !== 'CallExpression') current = current.parent
        return current.parent?.type === 'CallExpression' ? current.parent.arguments : []
      }
      const objectKeys = node => {
        if (node?.type !== 'ObjectExpression') return null
        const keys = []
        for (const property of node.properties) {
          if (property.type !== 'Property') return null
          if (property.computed) {
            const key = expressionKey(property.key)
            if (key === null) return null
            keys.push(key)
            continue
          }
          if (property.key?.type === 'Identifier') keys.push(property.key.name)
          else if (property.key?.type === 'Literal') keys.push(String(property.key.value))
          else return null
        }
        return keys
      }
      const directMutationEntries = (callee, args) => {
        const entries = new Map()
        if (callee?.type !== 'MemberExpression' || callee.computed) return []
        if (callee.object?.type !== 'Identifier' || callee.property?.type !== 'Identifier') return []
        const objectName = callee.object.name
        if (objectName !== 'Object' && objectName !== 'Reflect') return []
        if (!isDirectGlobalBuiltin(callee.object, objectName)) return []
        const method = callee.property.name
        const objectCall = objectName === 'Object' &&
          (method === 'assign' || method === 'defineProperty' || method === 'defineProperties')
        const reflectCall = objectName === 'Reflect' &&
          (method === 'set' || method === 'defineProperty')
        if (!objectCall && !reflectCall) return []
        if (args.some(arg => arg.type === 'SpreadElement')) return []
        for (const origin of originAll(args[0])) {
          const def = originDefs.get(origin)
          if (def === undefined) continue
          const methods = def.methods ?? {}
          let matches = false
          if (reflectCall || (objectCall && method === 'defineProperty')) {
            const key = expressionKey(args[1])
            matches = key === null || Object.hasOwn(methods, key)
          } else if (objectCall) {
            for (const source of args.slice(1)) {
              const keys = objectKeys(source)
              if (keys === null || keys.some(key => Object.hasOwn(methods, key))) {
                matches = true
                break
              }
            }
          }
          if (matches) {
            entries.set(def.entry.operation + '|' + def.label, def)
          }
        }
        return [...entries.values()]
      }
      const receiverEntries = expression => {
        const entries = new Map()
        for (const origin of originAll(expression)) {
          const def = originDefs.get(origin)
          if (def !== undefined) {
            entries.set(def.entry.operation + '|' + def.label, { entry: def.entry, symbol: def.label })
          }
        }
        if (entries.size > 0) return [...entries.values()]
        const namespace = namespaceOfExpression(expression)
        if (namespace !== null) {
          return moduleEntries(namespace.module).map(entry => ({ entry, symbol: namespace.module }))
        }
        return []
      }
      const reportDestructuring = (pattern, expression) => {
        if (pattern?.type !== 'ObjectPattern' && pattern?.type !== 'ArrayPattern') return
        for (const item of receiverEntries(expression)) {
          report(pattern, item.entry, item.symbol, 'destructures')
        }
      }
      const reportHelperReference = (node, key) => {
        const names = builtinObjectNames(node.object)
        if (names.size === 0) return
        let isHelper = node.computed
        if (!node.computed && key !== null) {
          for (const name of names) {
            if (guardedHelperKeys.get(name)?.has(key) === true) isHelper = true
          }
        }
        if (!isHelper) return
        const directName = [...names].find(name => isDirectGlobalBuiltin(node.object, name))
        const directAllowed = !node.computed && directName !== undefined && key !== null &&
          guardedHelperKeys.get(directName)?.has(key) === true && isDirectCallNoSpread(node)
        if (directAllowed) return
        const verb = useVerb(node) ?? 'references'
        for (const item of entriesFromExpressions(enclosingCallArguments(node))) {
          report(node, item.entry, item.symbol, verb, true)
        }
      }
      const isTopLevelDeclaration = node => {
        const parent = node?.parent
        if (parent?.type === 'Program') return true
        return (parent?.type === 'ExportNamedDeclaration' || parent?.type === 'ExportDefaultDeclaration') &&
          parent.parent?.type === 'Program'
      }
      const isApprovedCarrierOptionCall = call => {
        if (call?.type !== 'CallExpression' || call.callee.type !== 'Identifier') return false
        const variable = variableFor(call.callee)
        if (variable === null) return false
        for (const def of variable.defs) {
          if (def.type === 'ImportBinding') {
            const spec = def.node
            const module = resolveModule(def.parent?.source?.value)
            const imported = spec.type === 'ImportDefaultSpecifier'
              ? 'default'
              : spec.imported?.name ?? spec.imported?.value ?? null
            if (CARRIER_OPTION_HELPERS.some(item =>
              item.module === module && item.name === imported)) return true
            continue
          }
          if (def.type === 'FunctionName' && def.node?.id?.name && isTopLevelDeclaration(def.node)) {
            if (CARRIER_OPTION_HELPERS.some(item =>
              item.module === file && item.name === def.node.id.name)) return true
          }
        }
        return false
      }
      const useVerb = start => {
        let node = start
        const parentVerb = target => {
          const parent = target.parent
          if ((parent?.type === 'CallExpression' || parent?.type === 'NewExpression') && parent.callee === target) return 'calls'
          if (parent?.type === 'AssignmentExpression' && parent.left === target) return 'writes'
          if (parent?.type === 'UpdateExpression' && parent.argument === target) return 'mutates'
          if (parent?.type === 'UnaryExpression' && parent.operator === 'delete' && parent.argument === target) return 'mutates'
          return null
        }
        while (node.parent?.type === 'MemberExpression' && node.parent.object === node) {
          const member = node.parent
          const verb = parentVerb(member)
          if (verb !== null) return verb
          node = member
        }
        return parentVerb(node)
      }
      const walkScopes = (scope, visit) => {
        visit(scope)
        for (const child of scope.childScopes) walkScopes(child, visit)
      }

      return {
        Identifier (node) {
          const variable = variableFor(node)
          if (variable === null) return
          const reference = variable.references.find(item => item.identifier === node)
          if (reference === undefined || reference.init) return
          if (reference.isWrite() && !reference.isRead()) return
          if (node.parent?.type === 'MemberExpression' && node.parent.object === node) return
          const origins = originAll(node)
          if (origins.size === 0) return
          let current = node
          let helperArgument = false
          while (current.parent) {
            current = current.parent
            if (current.type === 'CallExpression') {
              helperArgument = current.arguments.includes(node) ||
                current.arguments.some(argument => argument.range[0] <= node.range[0] && node.range[1] <= argument.range[1])
              helperArgument = helperArgument && directHelperCallOfExpression(current.callee) !== null
              break
            }
          }
          if (helperArgument) return
          const verb = useVerb(node) ?? 'references'
          for (const origin of origins) {
            const def = originDefs.get(origin)
            if (def === undefined) continue
            if (def.properties !== undefined && def.methods === undefined) {
              const property = node.parent
              const carrierOption = property?.type === 'Property' &&
                property.parent?.type === 'ObjectExpression' &&
                property.parent.parent?.type === 'CallExpression' &&
                property.parent.parent.arguments.includes(property.parent) &&
                isApprovedCarrierOptionCall(property.parent.parent)
              if (carrierOption) continue
            }
            report(node, def.entry, def.label, verb)
          }
        },
        MemberExpression (node) {
          const key = memberPropertyKey(node)
          const namespace = namespaceOfExpression(node.object)
          if (namespace !== null) {
            if (key !== null) {
              const target = plainTargets.find(item =>
                item.entry.owner === namespace.module && item.symbol === key)
              if (target !== undefined) {
                if (file === target.entry.owner && isDirectCallNoSpread(node)) return
                report(node, target.entry, target.symbol, useVerb(node) ?? 'references', true)
                return
              }
              const factory = factoryIndex.find(item =>
                item.module === namespace.module && item.name === key)
              if (factory !== undefined) {
                const def = originDefs.get(factory.label)
                if (def !== undefined && !isDirectCallNoSpread(node)) {
                  report(node, def.entry, def.label, useVerb(node) ?? 'references', true)
                }
                return
              }
            }
            for (const entry of moduleEntries(namespace.module)) {
              report(node, entry, namespace.module, useVerb(node) ?? 'references', true)
            }
            return
          }
          reportHelperReference(node, key)
          if (node.computed) {
            const verb = useVerb(node) ?? 'references'
            for (const origin of originAll(node.object)) {
              const def = originDefs.get(origin)
              if (def?.methods) report(node, def.entry, def.label + '.' + (key ?? '[...]'), verb)
              else if (key === null && def?.properties !== undefined) {
                report(node, def.entry, def.label + '.[...]', verb)
              }
            }
            return
          }
          const isAssignmentTarget = node.parent?.type === 'AssignmentExpression' &&
            node.parent.left === node
          if (!isDirectCallCallee(node) && !isAssignmentTarget) {
            const member = originMember(node)
            if (member !== null) {
              report(node, member.def.entry, member.def.label + '.' + member.method, 'references')
            }
          }
        },
        Property (node) {
          if (node.parent?.type !== 'ObjectExpression' || !isStoredWrapper(node.parent)) return
          reportStoredOrigin(node.value, node.value)
        },
        ArrayExpression (node) {
          if (!isStoredWrapper(node)) return
          for (const element of node.elements) {
            if (element === null || element.type === 'SpreadElement') continue
            reportStoredOrigin(element, element)
          }
        },
        CallExpression (node) {
          const factoryLabel = factoryLabelOfCallee(node.callee)
          if (factoryLabel !== null) {
            const def = originDefs.get(factoryLabel)
            const parent = node.parent
            const stored = def !== undefined && (
              (parent?.type === 'Property' && parent.parent?.type === 'ObjectExpression') ||
              parent?.type === 'ArrayExpression' ||
              (parent?.type === 'AssignmentExpression' && parent.right === node &&
                parent.left.type === 'MemberExpression'))
            const passedAsArgument = def !== undefined &&
              parent?.type === 'CallExpression' && parent.arguments.includes(node)
            if (stored) report(node, def.entry, def.label, 'stores')
            else if (passedAsArgument) report(node, def.entry, def.label, 'stores')
          }
          for (const mutation of directMutationEntries(node.callee, node.arguments)) {
            report(node, mutation.entry, mutation.label, 'mutates')
          }
          if (!isGuardedHelperLike(node.callee)) {
            for (const argument of node.arguments) {
              if (argument.type === 'SpreadElement') continue
              if (originAll(argument).size > 0) reportStoredOrigin(argument, argument)
            }
          } else if (directHelperCallOfExpression(node.callee) !== null) {
            for (const argument of node.arguments.slice(1)) {
              for (const origin of originsDeep(argument)) {
                const def = originDefs.get(origin)
                if (def !== undefined) report(argument, def.entry, def.label, 'stores')
              }
            }
          }
          reportOrigin(node.callee, 'calls')
        },
        AssignmentExpression (node) {
          if (node.left.type === 'ObjectPattern' || node.left.type === 'ArrayPattern') {
            reportDestructuring(node.left, node.right)
          } else {
            if (node.left.type === 'MemberExpression') reportStoredOrigin(node.right, node.right)
            reportOrigin(node.left, 'writes')
          }
        },
        VariableDeclarator (node) {
          reportDestructuring(node.id, node.init)
        },
        UpdateExpression (node) {
          reportOrigin(node.argument, 'mutates')
        },
        UnaryExpression (node) {
          if (node.operator === 'delete') reportOrigin(node.argument, 'mutates')
        },
        ExportNamedDeclaration (node) {
          if (node.source === null || node.source === undefined) {
            for (const specifier of node.specifiers) {
              if (specifier.type !== 'ExportSpecifier') continue
              const local = specifier.local
              if (local?.type !== 'Identifier') continue
              const variable = variableFor(local)
              if (variable === null) continue
              let info = importInfoOfVariable(variable)
              if (info === null) {
                for (const value of variableValues(variable)) {
                  if (value.type !== 'Identifier') continue
                  const imported = variableFor(value)
                  info = imported === null ? null : importInfoOfVariable(imported)
                  if (info !== null) break
                }
              }
              if (info === null) continue
              if (info.kind === 'operation') {
                report(specifier, info.target.entry, info.target.symbol, 're-exports', true)
              } else if (info.kind === 'factory') {
                report(specifier, info.def.entry, info.def.label, 're-exports', true)
              } else {
                for (const entry of moduleEntries(info.module)) {
                  report(specifier, entry, entry.owner, 're-exports', true)
                }
              }
            }
            return
          }
          const module = resolveModule(node.source.value)
          if (module === null) return
          for (const specifier of node.specifiers) {
            if (specifier.type !== 'ExportSpecifier') continue
            const imported = specifier.local?.name ?? specifier.local?.value ?? null
            if (imported === null) continue
            const target = plainTargets.find(item =>
              item.entry.owner === module && item.symbol === imported)
            if (target !== undefined) {
              report(specifier, target.entry, target.symbol, 're-exports', true)
              continue
            }
            const factory = factoryIndex.find(item =>
              item.module === module && item.name === imported)
            if (factory !== undefined) {
              const def = originDefs.get(factory.label)
              if (def !== undefined) report(specifier, def.entry, def.label, 're-exports', true)
            }
          }
        },
        ExportAllDeclaration (node) {
          if (node.source === null || node.source === undefined) return
          const module = resolveModule(node.source.value)
          if (module === null) return
          for (const entry of moduleEntries(module)) report(node, entry, entry.owner, 're-exports', true)
        },
        'Program:exit' (node) {
          const rootScope = sourceCode.getScope(node)
          walkScopes(rootScope, scope => {
            for (const variable of scope.variables) {
              const info = importInfoOfVariable(variable)
              if (info === null) continue
              if (info.kind === 'operation') {
                for (const reference of variable.references) {
                  if (file === info.target.entry.owner &&
                    isDirectCallNoSpread(reference.identifier)) continue
                  report(reference.identifier, info.target.entry, info.target.symbol,
                    useVerb(reference.identifier) ?? 'references', true)
                }
                continue
              }
              if (info.kind === 'factory') {
                for (const reference of variable.references) {
                  if (isDirectCallNoSpread(reference.identifier)) continue
                  report(reference.identifier, info.def.entry, info.def.label,
                    useVerb(reference.identifier) ?? 'references', true)
                }
                continue
              }
              for (const reference of variable.references) {
                const id = reference.identifier
                if (id.parent?.type === 'MemberExpression' && id.parent.object === id) continue
                for (const entry of moduleEntries(info.module)) {
                  report(id, entry, entry.owner, useVerb(id) ?? 'references', true)
                }
              }
            }
          })
        }
      }
    }
  }
}
