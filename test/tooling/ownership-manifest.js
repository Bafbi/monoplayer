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
    for (const origin of entry.origins ?? []) {
      originDefs.set(origin.label, { ...origin, entry })
    }
  }
  const factoryIndex = [...originDefs.values()]
    .filter(origin => origin.factory !== undefined)
    .map(origin => ({
      module: origin.factory.module,
      name: origin.factory.name,
      label: origin.label
    }))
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
      const report = (node, entry, symbol, verb) => {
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

      const importDef = def => {
        if (def.type !== 'ImportBinding') return null
        const spec = def.node
        const module = resolveModule(def.parent?.source?.value)
        if (module === null) return null
        if (spec.type === 'ImportNamespaceSpecifier') return { module, imported: null, namespace: true }
        if (spec.type === 'ImportDefaultSpecifier') return { module, imported: 'default', namespace: false }
        return { module, imported: spec.imported?.name ?? spec.imported?.value ?? null, namespace: false }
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

      const targetFor = (module, name) => plainTargets.find(item =>
        item.entry.owner === module &&
        item.entry.owner !== file &&
        item.symbol === name) ?? null

      const operationOfImport = info => targetFor(info.module, info.imported)

      const parentVerb = node => {
        const parent = node.parent
        if ((parent?.type === 'CallExpression' || parent?.type === 'NewExpression') && parent.callee === node) return 'calls'
        if (parent?.type === 'AssignmentExpression' && parent.left === node) return 'writes'
        if (parent?.type === 'UpdateExpression' && parent.argument === node) return 'mutates'
        if (parent?.type === 'UnaryExpression' && parent.operator === 'delete' && parent.argument === node) return 'mutates'
        return null
      }

      const useVerb = start => {
        let node = start
        while (node.parent?.type === 'MemberExpression' && node.parent.object === node) {
          const member = node.parent
          const verb = parentVerb(member)
          if (verb !== null) return verb
          node = member
        }
        return parentVerb(node)
      }

      const writesBindingDirectly = identifier => {
        const parent = identifier.parent
        return (parent?.type === 'AssignmentExpression' && parent.left === identifier) ||
          (parent?.type === 'UpdateExpression' && parent.argument === identifier)
      }

      const propertyKey = node => {
        if (node?.type === 'Identifier') return node.name
        if (node?.type === 'Literal') return String(node.value)
        return null
      }

      const destructuredBinding = (pattern, variableName) => {
        for (const property of pattern.properties) {
          if (property.type !== 'Property') continue
          let local = property.value
          if (local.type === 'AssignmentPattern') local = local.left
          if (local.type !== 'Identifier' || local.name !== variableName) continue
          const key = property.computed ? expressionKey(property.key) : propertyKey(property.key)
          return { key }
        }
        return null
      }

      const destructuredKey = (pattern, variableName) =>
        destructuredBinding(pattern, variableName)?.key ?? null

      const patternPath = (root, target) => {
        if (root === target) return []
        if (root === null || root === undefined) return null
        if (root.type === 'AssignmentPattern') return patternPath(root.left, target)
        if (root.type === 'ObjectPattern') {
          for (const property of root.properties) {
            if (property.type !== 'Property') return null
            const key = property.computed ? expressionKey(property.key) : propertyKey(property.key)
            if (key === null) return null
            const rest = patternPath(property.value, target)
            if (rest !== null) return [key, ...rest]
          }
          return null
        }
        if (root.type === 'ArrayPattern') {
          for (let index = 0; index < root.elements.length; index += 1) {
            const element = root.elements[index]
            if (element === null || element.type === 'RestElement') return null
            const rest = patternPath(element, target)
            if (rest !== null) return [index, ...rest]
          }
          return null
        }
        return null
      }

      const memberProjection = (object, segment) => ({
        type: 'MemberExpression',
        computed: typeof segment === 'number',
        optional: false,
        object,
        property: typeof segment === 'number'
          ? { type: 'Literal', value: segment }
          : { type: 'Identifier', name: segment }
      })

      const projectExpression = (expression, path) => {
        let current = expression
        for (const segment of path) {
          const arrayIndex = typeof segment === 'number'
            ? segment
            : typeof segment === 'string' && /^\d+$/.test(segment) ? Number(segment) : null
          if (arrayIndex !== null && current?.type === 'ArrayExpression') {
            const element = current.elements[arrayIndex]
            if (!element || element.type === 'SpreadElement') return memberProjection(current, arrayIndex)
            current = element
          } else if (typeof segment === 'number') {
            return memberProjection(current, segment)
          } else {
            if (current?.type !== 'ObjectExpression') return memberProjection(current, segment)
            let found = null
            for (const property of current.properties) {
              if (property.type !== 'Property') {
                found = null
                break
              }
              const key = property.computed ? expressionKey(property.key) : propertyKey(property.key)
              if (key === segment) {
                found = property.value
                break
              }
            }
            if (found === null) return memberProjection(current, segment)
            current = found
          }
        }
        return current
      }

      const projectLiteralValue = (expression, path) => {
        let current = expression
        for (const segment of path) {
          if (current?.type === 'ArrayExpression') {
            const index = typeof segment === 'number'
              ? segment
              : typeof segment === 'string' && /^\d+$/.test(segment) ? Number(segment) : null
            if (index === null) return null
            const element = current.elements[index]
            if (!element || element.type === 'SpreadElement') return null
            current = element
            continue
          }
          if (current?.type === 'ObjectExpression') {
            let found = null
            for (const property of current.properties) {
              if (property.type !== 'Property') return null
              const key = property.computed ? expressionKey(property.key) : propertyKey(property.key)
              if (key === segment) {
                found = property.value
                break
              }
            }
            if (found === null) return null
            current = found
            continue
          }
          return null
        }
        return current
      }

      const literalMemberProjection = expression => {
        let current = expression
        if (current?.type === 'ChainExpression') current = current.expression
        if (current?.type !== 'MemberExpression') return null
        const path = []
        while (current?.type === 'MemberExpression') {
          const key = memberKey(current)
          if (key === null) return null
          path.unshift(key)
          current = current.object?.type === 'ChainExpression' ? current.object.expression : current.object
        }
        if (current?.type !== 'ObjectExpression' && current?.type !== 'ArrayExpression') return null
        return projectLiteralValue(current, path)
      }

      const valueExpressions = variable => {
        const expressions = []
        for (const def of variable.defs) {
          if (def.type !== 'Variable') continue
          const declarator = def.node
          const init = declarator?.init
          if (init === null || init === undefined) continue
          if (declarator.id.type === 'ObjectPattern' || declarator.id.type === 'ArrayPattern') {
            const path = patternPath(declarator.id, def.name)
            if (path === null) continue
            const projected = projectExpression(init, path)
            if (projected !== null) expressions.push(projected)
            continue
          }
          expressions.push(init)
        }
        for (const reference of variable.references) {
          if (!reference.isWrite()) continue
          let node = reference.identifier
          while (node.parent && node.parent.type !== 'AssignmentExpression') node = node.parent
          const assignment = node.parent
          if (assignment?.type !== 'AssignmentExpression') continue
          if (assignment.left === reference.identifier) {
            expressions.push(assignment.right)
            continue
          }
          const path = patternPath(assignment.left, reference.identifier)
          if (path === null) continue
          const projected = projectExpression(assignment.right, path)
          if (projected !== null) expressions.push(projected)
        }
        return expressions
      }

      const destructuredProjectionsOfVariable = variable => {
        const projections = []
        for (const def of variable.defs) {
          if (def.type !== 'Variable' || def.node?.id?.type !== 'ObjectPattern') continue
          const declarator = def.node
          if (declarator.init === null || declarator.init === undefined) continue
          const binding = destructuredBinding(declarator.id, variable.name)
          if (binding !== null) projections.push({ key: binding.key, receiver: declarator.init })
        }
        for (const reference of variable.references) {
          if (!reference.isWrite()) continue
          let node = reference.identifier
          while (node.parent && node.parent.type !== 'AssignmentExpression') node = node.parent
          const assignment = node.parent
          if (assignment?.type !== 'AssignmentExpression' || assignment.left === reference.identifier) continue
          if (assignment.left.type !== 'ObjectPattern') continue
          const binding = destructuredBinding(assignment.left, variable.name)
          if (binding !== null) projections.push({ key: binding.key, receiver: assignment.right })
        }
        return projections
      }

      const namespaceOfVariable = (variable, seen = new Set()) => {
        if (variable === null || seen.has(variable)) return null
        const nextSeen = new Set(seen)
        nextSeen.add(variable)
        for (const def of variable.defs) {
          const info = importDef(def)
          if (info?.namespace === true) return info
        }
        for (const expression of valueExpressions(variable)) {
          if (expression.type !== 'Identifier') continue
          const info = namespaceOfVariable(variableFor(expression), nextSeen)
          if (info !== null) return info
        }
        return null
      }

      const namespaceMember = identifier => {
        if (identifier?.type !== 'Identifier') return null
        return namespaceOfVariable(variableFor(identifier))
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
        const nextSeen = new Set(seen)
        nextSeen.add(variable)
        const keys = new Set()
        let unknown = false
        for (const value of valueExpressions(variable)) {
          const key = expressionKey(value, nextSeen)
          if (key === null) unknown = true
          else keys.add(key)
        }
        if (unknown || keys.size !== 1) return null
        return [...keys][0]
      }

      const resolveValueExpression = (expression, fromImport, fromNamespace, seen) => {
        if (expression === null || expression === undefined) return null
        if (expression.type === 'ChainExpression') {
          return resolveValueExpression(expression.expression, fromImport, fromNamespace, seen)
        }
        if (expression.type === 'ConditionalExpression') {
          const consequent = resolveValueExpression(expression.consequent, fromImport, fromNamespace, seen)
          return consequent !== null
            ? consequent
            : resolveValueExpression(expression.alternate, fromImport, fromNamespace, seen)
        }
        if (expression.type === 'LogicalExpression') {
          const left = resolveValueExpression(expression.left, fromImport, fromNamespace, seen)
          return left !== null
            ? left
            : resolveValueExpression(expression.right, fromImport, fromNamespace, seen)
        }
        if (expression.type === 'SequenceExpression') {
          return expression.expressions.length === 0
            ? null
            : resolveValueExpression(expression.expressions[expression.expressions.length - 1],
              fromImport, fromNamespace, seen)
        }
        if (expression.type === 'Identifier') {
          return resolveVariable(variableFor(expression), fromImport, fromNamespace, seen)
        }
        if (expression.type !== 'MemberExpression') return null
        const namespace = namespaceMember(expression.object)
        if (namespace === null) return null
        const key = expression.computed
          ? expressionKey(expression.property)
          : expression.property.type === 'Identifier' ? expression.property.name : null
        return key === null ? null : fromNamespace(namespace, key)
      }

      const resolveVariable = (variable, fromImport, fromNamespace, seen = new Set()) => {
        if (variable === null || seen.has(variable)) return null
        const nextSeen = new Set(seen)
        nextSeen.add(variable)
        for (const def of variable.defs) {
          const info = importDef(def)
          if (info !== null) {
            if (info.namespace) continue
            const result = fromImport(info)
            if (result !== null) return result
            continue
          }
          if (def.type !== 'Variable' || def.node?.id?.type !== 'ObjectPattern') continue
          const key = destructuredKey(def.node.id, variable.name)
          if (key === null) continue
          const namespace = namespaceMember(def.node.init)
          if (namespace === null) continue
          const result = fromNamespace(namespace, key)
          if (result !== null) return result
        }
        for (const init of valueExpressions(variable)) {
          const result = resolveValueExpression(init, fromImport, fromNamespace, nextSeen)
          if (result !== null) return result
        }
        return null
      }

      const aliasTarget = variable => resolveVariable(variable,
        info => operationOfImport(info),
        (namespace, name) => targetFor(namespace.module, name))

      const factoryOfVariable = variable => resolveVariable(variable,
        info => factoryIndex.find(item =>
          item.module === info.module && item.name === info.imported)?.label ?? null,
        (namespace, name) => factoryIndex.find(item =>
          item.module === namespace.module && item.name === name)?.label ?? null)

      const factoryCallLabel = callee => {
        if (callee === null || callee === undefined) return null
        if (callee.type === 'ChainExpression') return factoryCallLabel(callee.expression)
        if (callee.type === 'ConditionalExpression') {
          const consequent = factoryCallLabel(callee.consequent)
          return consequent !== null ? consequent : factoryCallLabel(callee.alternate)
        }
        if (callee.type === 'LogicalExpression') {
          const left = factoryCallLabel(callee.left)
          return left !== null ? left : factoryCallLabel(callee.right)
        }
        if (callee.type === 'SequenceExpression') {
          return callee.expressions.length === 0
            ? null
            : factoryCallLabel(callee.expressions[callee.expressions.length - 1])
        }
        if (callee.type === 'Identifier') return factoryOfVariable(variableFor(callee))
        if (callee.type === 'MemberExpression') {
          const namespace = namespaceMember(callee.object)
          if (namespace === null) return null
          const key = callee.computed
            ? expressionKey(callee.property)
            : callee.property.type === 'Identifier' ? callee.property.name : null
          if (key === null) return null
          const factory = factoryIndex.find(item =>
            item.module === namespace.module && item.name === key)
          return factory === undefined ? null : factory.label
        }
        return null
      }

      const factoryInvocationOfExpression = (expression, seen = new Set()) => {
        if (expression === null || expression === undefined) return null
        if (expression.type === 'ChainExpression') {
          return factoryInvocationOfExpression(expression.expression, seen)
        }
        if (expression.type === 'ConditionalExpression') {
          const consequent = factoryInvocationOfExpression(expression.consequent, seen)
          return consequent !== null
            ? consequent
            : factoryInvocationOfExpression(expression.alternate, seen)
        }
        if (expression.type === 'LogicalExpression') {
          const left = factoryInvocationOfExpression(expression.left, seen)
          return left !== null ? left : factoryInvocationOfExpression(expression.right, seen)
        }
        if (expression.type === 'Identifier') {
          const variable = variableFor(expression)
          if (variable === null || seen.has(variable)) return null
          const nextSeen = new Set(seen)
          nextSeen.add(variable)
          for (const value of valueExpressions(variable)) {
            const result = factoryInvocationOfExpression(value, nextSeen)
            if (result !== null) return result
          }
          return null
        }
        if (expression.type !== 'MemberExpression') return null
        const method = memberKey(expression)
        if (method !== 'call' && method !== 'apply' && method !== 'bind') return null
        const label = factoryCallLabel(expression.object)
        if (label === null) return null
        const def = originDefs.get(label)
        return def === undefined ? null : { entry: def.entry, label: def.label }
      }

      const originDefFor = (origin, method) => {
        const def = originDefs.get(origin)
        if (def === undefined || def.methods === undefined || !Object.hasOwn(def.methods, method)) return null
        return def
      }

      const memberKey = node => node.computed
        ? expressionKey(node.property)
        : node.property.type === 'Identifier' ? node.property.name : null

      const literalProjectionTarget = node => {
        const literal = literalMemberProjection(node)
        return literal === null ? null : plainTargetOfExpression(literal)
      }

      const localReference = node => {
        if (node?.type === 'ChainExpression') return localReference(node.expression)
        if (node?.type === 'Identifier') return { base: node, path: [] }
        if (node?.type !== 'MemberExpression') return null
        const key = memberKey(node)
        if (key === null) return null
        const inner = localReference(node.object)
        if (inner === null) return null
        return { base: inner.base, path: [...inner.path, key] }
      }

      const originOfProjectedValue = (expression, path, seen = new Set()) => {
        if (expression === null || expression === undefined) return null
        if (expression.type === 'ChainExpression') return originOfProjectedValue(expression.expression, path, seen)
        if (expression.type === 'Identifier') {
          return originOfProjectedVariable(variableFor(expression), path, seen)
        }
        if (expression.type === 'ConditionalExpression') {
          const consequent = originOfProjectedValue(expression.consequent, path, seen)
          return consequent !== null
            ? consequent
            : originOfProjectedValue(expression.alternate, path, seen)
        }
        if (expression.type === 'LogicalExpression') {
          const left = originOfProjectedValue(expression.left, path, seen)
          return left !== null
            ? left
            : originOfProjectedValue(expression.right, path, seen)
        }
        if (expression.type === 'MemberExpression') {
          const ref = localReference(expression)
          if (ref !== null) {
            const projected = originOfProjectedVariable(variableFor(ref.base), [...ref.path, ...path], seen)
            if (projected !== null) return projected
          }
          const literal = literalMemberProjection(expression)
          return literal === null ? null : originOfProjectedValue(literal, path, seen)
        }
        if (expression.type === 'ObjectExpression' || expression.type === 'ArrayExpression') {
          const projected = projectExpression(expression, path)
          if (projected === null) return null
          return originOfExpression(projected, seen)
        }
        return null
      }

      const originOfProjectedVariable = (variable, path, seen = new Set()) => {
        if (variable === null || seen.has(variable)) return null
        const nextSeen = new Set(seen)
        nextSeen.add(variable)
        for (const value of valueExpressions(variable)) {
          const origin = originOfProjectedValue(value, path, nextSeen)
          if (origin !== null) return origin
        }
        return null
      }

      const originOfExpression = (expression, seen = new Set()) => {
        if (expression === null || expression === undefined) return null
        if (expression.type === 'ChainExpression') return originOfExpression(expression.expression, seen)
        if (expression.type === 'ConditionalExpression') {
          const consequent = originOfExpression(expression.consequent, seen)
          return consequent !== null ? consequent : originOfExpression(expression.alternate, seen)
        }
        if (expression.type === 'LogicalExpression') {
          const left = originOfExpression(expression.left, seen)
          return left !== null ? left : originOfExpression(expression.right, seen)
        }
        if (expression.type === 'SequenceExpression') {
          return expression.expressions.length === 0
            ? null
            : originOfExpression(expression.expressions[expression.expressions.length - 1], seen)
        }
        if (expression.type === 'Identifier') return originOfVariable(variableFor(expression), seen)
        if (expression.type === 'MemberExpression') {
          const key = memberKey(expression)
          if (key === null) return null
          const origin = originOfExpression(expression.object, seen)
          if (origin !== null) {
            const def = originDefs.get(origin)
            const produced = def?.properties?.[key]
            if (typeof produced === 'string') return produced
          }
          const ref = localReference(expression)
          if (ref !== null && ref.path.length > 0) {
            const projected = originOfProjectedVariable(variableFor(ref.base), ref.path, seen)
            if (projected !== null) return projected
          }
          const literal = literalMemberProjection(expression)
          if (literal !== null) return originOfExpression(literal, seen)
          return null
        }
        if (expression.type !== 'CallExpression') return null
        const factoryLabel = factoryCallLabel(expression.callee)
        if (factoryLabel !== null) return factoryLabel
        const callee = expression.callee
        if (callee.type !== 'MemberExpression') return null
        const key = memberKey(callee)
        if (key === null) return null
        const receiver = originOfExpression(callee.object, seen)
        if (receiver === null) return null
        const def = originDefFor(receiver, key)
        if (def === null) return null
        const produced = def.methods[key]
        return typeof produced === 'string' ? produced : null
      }

      const originsInValue = (expression, seen = new Set()) => {
        const origins = new Set()
        if (expression === null || expression === undefined) return origins
        if (expression.type === 'ChainExpression') return originsInValue(expression.expression, seen)
        if (expression.type === 'Identifier') {
          const origin = originOfExpression(expression)
          if (origin !== null) origins.add(origin)
          const variable = variableFor(expression)
          if (variable === null || seen.has(variable)) return origins
          const nextSeen = new Set(seen)
          nextSeen.add(variable)
          for (const value of valueExpressions(variable)) {
            for (const item of originsInValue(value, nextSeen)) origins.add(item)
          }
          return origins
        }
        if (expression.type === 'ConditionalExpression') {
          for (const branch of [expression.consequent, expression.alternate]) {
            for (const item of originsInValue(branch, seen)) origins.add(item)
          }
          return origins
        }
        if (expression.type === 'LogicalExpression') {
          for (const branch of [expression.left, expression.right]) {
            for (const item of originsInValue(branch, seen)) origins.add(item)
          }
          return origins
        }
        if (expression.type === 'ObjectExpression') {
          for (const property of expression.properties) {
            const value = property.type === 'SpreadElement' ? property.argument : property.value
            for (const item of originsInValue(value, seen)) origins.add(item)
          }
          return origins
        }
        if (expression.type === 'ArrayExpression') {
          for (const element of expression.elements) {
            if (element === null) continue
            const value = element.type === 'SpreadElement' ? element.argument : element
            for (const item of originsInValue(value, seen)) origins.add(item)
          }
          return origins
        }
        const origin = originOfExpression(expression)
        if (origin !== null) origins.add(origin)
        return origins
      }

      const originOfVariable = (variable, seen = new Set()) => {
        if (variable === null || seen.has(variable)) return null
        const nextSeen = new Set(seen)
        nextSeen.add(variable)
        for (const def of variable.defs) {
          if (def.type !== 'Variable') continue
          const declarator = def.node
          const init = declarator?.init
          if (init === null || init === undefined) continue
          if (declarator.id.type === 'ObjectPattern') {
            const key = destructuredKey(declarator.id, variable.name)
            if (key === null) continue
            const origin = originOfExpression(init, nextSeen)
            if (origin === null) continue
            const produced = originDefs.get(origin)?.properties?.[key]
            if (typeof produced === 'string') return produced
            continue
          }
          const origin = originOfExpression(init, nextSeen)
          if (origin !== null) return origin
        }
        for (const init of valueExpressions(variable)) {
          const origin = originOfExpression(init, nextSeen)
          if (origin !== null) return origin
        }
        return null
      }

      const originMember = node => {
        if (node?.type !== 'MemberExpression' || node.computed || node.property.type !== 'Identifier') return null
        for (const origin of originsInValue(node.object)) {
          const def = originDefFor(origin, node.property.name)
          if (def !== null) return { def, method: node.property.name }
        }
        return null
      }

      const originMethodOfVariable = (variable, seen = new Set()) => {
        if (variable === null || seen.has(variable)) return null
        const nextSeen = new Set(seen)
        nextSeen.add(variable)
        for (const def of variable.defs) {
          if (def.type !== 'Variable') continue
          const declarator = def.node
          const init = declarator?.init
          if (init === null || init === undefined) continue
          if (declarator.id.type !== 'ObjectPattern') continue
          const key = destructuredKey(declarator.id, variable.name)
          if (key === null) continue
          const origin = originOfExpression(init, nextSeen)
          if (origin === null) continue
          const originDef = originDefFor(origin, key)
          if (originDef !== null) return { def: originDef, method: key }
        }
        for (const init of valueExpressions(variable)) {
          if (init.type === 'MemberExpression') {
            const key = memberKey(init)
            if (key === null) continue
            const origin = originOfExpression(init.object, nextSeen)
            if (origin === null) continue
            const originDef = originDefFor(origin, key)
            if (originDef !== null) return { def: originDef, method: key }
          }
          if (init.type === 'Identifier') {
            const result = originMethodOfVariable(variableFor(init), nextSeen)
            if (result !== null) return result
          }
        }
        return null
      }

      const plainTargetOfExpression = expression => {
        if (expression === null || expression === undefined) return null
        if (expression.type === 'ChainExpression') return plainTargetOfExpression(expression.expression)
        if (expression.type === 'ConditionalExpression') {
          const consequent = plainTargetOfExpression(expression.consequent)
          return consequent !== null
            ? consequent
            : plainTargetOfExpression(expression.alternate)
        }
        if (expression.type === 'LogicalExpression') {
          const left = plainTargetOfExpression(expression.left)
          return left !== null
            ? left
            : plainTargetOfExpression(expression.right)
        }
        if (expression.type === 'SequenceExpression') {
          return expression.expressions.length === 0
            ? null
            : plainTargetOfExpression(expression.expressions[expression.expressions.length - 1])
        }
        if (expression.type === 'Identifier') {
          const variable = variableFor(expression)
          return variable === null ? null : aliasTarget(variable)
        }
        if (expression.type !== 'MemberExpression') return null
        const literal = literalMemberProjection(expression)
        if (literal !== null) {
          const projected = plainTargetOfExpression(literal)
          if (projected !== null) return projected
        }
        const namespace = namespaceMember(expression.object)
        if (namespace === null) return null
        const key = memberKey(expression)
        return key === null ? null : targetFor(namespace.module, key)
      }

      const isStoredWrapper = wrapper => {
        let current = wrapper
        let sawWrapper = wrapper.type === 'ObjectExpression' || wrapper.type === 'ArrayExpression'
        while (current.parent) {
          const parent = current.parent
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
          if (parent.type === 'ConditionalExpression' &&
            (parent.consequent === current || parent.alternate === current)) {
            current = parent
            continue
          }
          if (parent.type === 'LogicalExpression' &&
            (parent.left === current || parent.right === current)) {
            current = parent
            continue
          }
          break
        }
        if (!sawWrapper) return false
        const parent = current.parent
        if (parent?.type === 'VariableDeclarator' && parent.init === current) return true
        if (parent?.type === 'AssignmentExpression' && parent.right === current &&
          parent.left.type !== 'ObjectPattern' && parent.left.type !== 'ArrayPattern') return true
        return false
      }

      const storedTargetOfExpression = expression => {
        if (expression === null || expression === undefined) return null
        const origin = originOfExpression(expression)
        if (origin !== null) {
          const def = originDefs.get(origin)
          return def === undefined ? null : { entry: def.entry, symbol: def.label }
        }
        const target = plainTargetOfExpression(expression)
        if (target !== null) return target
        const member = originMember(expression)
        if (member !== null) {
          return { entry: member.def.entry, symbol: member.def.label + '.' + member.method }
        }
        return null
      }

      const builtinObjectNamesOfExpression = (expression, seen = new Set()) => {
        const names = new Set()
        if (expression === null || expression === undefined) return names
        if (expression.type === 'ChainExpression') {
          return builtinObjectNamesOfExpression(expression.expression, seen)
        }
        if (expression.type === 'ConditionalExpression') {
          for (const branch of [expression.consequent, expression.alternate]) {
            for (const name of builtinObjectNamesOfExpression(branch, seen)) names.add(name)
          }
          return names
        }
        if (expression.type === 'LogicalExpression') {
          for (const branch of [expression.left, expression.right]) {
            for (const name of builtinObjectNamesOfExpression(branch, seen)) names.add(name)
          }
          return names
        }
        if (expression.type === 'SequenceExpression') {
          return expression.expressions.length === 0
            ? names
            : builtinObjectNamesOfExpression(expression.expressions[expression.expressions.length - 1], seen)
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
        for (const value of valueExpressions(variable)) {
          for (const name of builtinObjectNamesOfExpression(value, nextSeen)) names.add(name)
        }
        return names
      }

      const builtinTargetsOfExpression = (expression, seen = new Set()) => {
        const targets = []
        if (expression === null || expression === undefined) return targets
        if (expression.type === 'ChainExpression') {
          return builtinTargetsOfExpression(expression.expression, seen)
        }
        if (expression.type === 'ConditionalExpression') {
          for (const branch of [expression.consequent, expression.alternate]) {
            for (const target of builtinTargetsOfExpression(branch, seen)) targets.push(target)
          }
          return targets
        }
        if (expression.type === 'LogicalExpression') {
          for (const branch of [expression.left, expression.right]) {
            for (const target of builtinTargetsOfExpression(branch, seen)) targets.push(target)
          }
          return targets
        }
        if (expression.type === 'SequenceExpression') {
          return expression.expressions.length === 0
            ? targets
            : builtinTargetsOfExpression(expression.expressions[expression.expressions.length - 1], seen)
        }
        if (expression.type === 'CallExpression') {
          const callee = expression.callee
          if (callee?.type === 'MemberExpression' && memberKey(callee) === 'bind') {
            const helperTargets = builtinTargetsOfExpression(callee.object, seen)
            const boundArgs = expression.arguments.slice(1)
            for (const target of helperTargets) {
              targets.push({
                ...target,
                boundArgs: [...(target.boundArgs ?? []), ...boundArgs]
              })
            }
          }
          return targets
        }
        if (expression.type === 'Identifier') {
          const variable = variableFor(expression)
          if (variable === null || seen.has(variable)) return targets
          const nextSeen = new Set(seen)
          nextSeen.add(variable)
          for (const value of valueExpressions(variable)) {
            for (const target of builtinTargetsOfExpression(value, nextSeen)) targets.push(target)
          }
          return targets
        }
        if (expression.type !== 'MemberExpression') return targets
        const method = memberKey(expression)
        const objects = builtinObjectNamesOfExpression(expression.object)
        if (objects.size > 0) {
          for (const object of objects) targets.push({ object, method })
          return targets
        }
        if (method === 'call' || method === 'apply') {
          for (const target of builtinTargetsOfExpression(expression.object, seen)) {
            targets.push({ ...target, invoke: method })
          }
        }
        return targets
      }

      const objectKeys = node => {
        if (node?.type !== 'ObjectExpression') return null
        const keys = []
        for (const property of node.properties) {
          if (property.type !== 'Property') return null
          const key = property.computed ? expressionKey(property.key) : propertyKey(property.key)
          if (key === null) return null
          keys.push(key)
        }
        return keys
      }

      const applyInvocationArgs = expression => {
        if (expression?.type === 'ArrayExpression') {
          if (expression.elements.some(element => element === null || element.type === 'SpreadElement')) {
            return null
          }
          return expression.elements
        }
        if (expression?.type === 'Identifier') {
          const variable = variableFor(expression)
          if (variable === null) return null
          for (const value of valueExpressions(variable)) {
            if (value.type === 'ArrayExpression') return applyInvocationArgs(value)
          }
        }
        return null
      }

      const isGuardedMutationTarget = target =>
        target.method === null ||
        (target.object === 'Object' &&
          (target.method === 'assign' || target.method === 'defineProperty' ||
            target.method === 'defineProperties')) ||
        (target.object === 'Reflect' &&
          (target.method === 'set' || target.method === 'defineProperty'))

      const builtinInvocationFormOfExpression = (expression, seen = new Set()) => {
        if (expression === null || expression === undefined) return null
        if (expression.type === 'ChainExpression') {
          return builtinInvocationFormOfExpression(expression.expression, seen)
        }
        if (expression.type === 'ConditionalExpression') {
          const consequent = builtinInvocationFormOfExpression(expression.consequent, seen)
          return consequent !== null
            ? consequent
            : builtinInvocationFormOfExpression(expression.alternate, seen)
        }
        if (expression.type === 'LogicalExpression') {
          const left = builtinInvocationFormOfExpression(expression.left, seen)
          return left !== null
            ? left
            : builtinInvocationFormOfExpression(expression.right, seen)
        }
        if (expression.type === 'Identifier') {
          const variable = variableFor(expression)
          if (variable === null || seen.has(variable)) return null
          const nextSeen = new Set(seen)
          nextSeen.add(variable)
          for (const value of valueExpressions(variable)) {
            const result = builtinInvocationFormOfExpression(value, nextSeen)
            if (result !== null) return result
          }
          return null
        }
        if (expression.type !== 'MemberExpression') return null
        const invoke = memberKey(expression)
        if (invoke !== 'call' && invoke !== 'apply' && invoke !== 'bind') return null
        const targets = builtinTargetsOfExpression(expression.object)
          .filter(isGuardedMutationTarget)
        return targets.length === 0 ? null : { invoke, targets }
      }

      const originMutationCall = (callee, args) => {
        const targets = builtinTargetsOfExpression(callee)
        if (targets.length === 0) return null
        for (const target of targets) {
          let invocationArgs = args
          if (target.invoke === 'call') invocationArgs = args.slice(1)
          else if (target.invoke === 'apply') invocationArgs = applyInvocationArgs(args[1])
          if (invocationArgs === null) continue
          if (target.boundArgs !== undefined) {
            invocationArgs = [...target.boundArgs, ...invocationArgs]
          }
          if (target.method === null) {
            const origin = originOfExpression(invocationArgs[0])
            if (origin === null) continue
            const def = originDefs.get(origin)
            if (def !== undefined) return def
            continue
          }
          const method = target.method
          const objectCall = target.object === 'Object' &&
            (method === 'assign' || method === 'defineProperty' || method === 'defineProperties')
          const reflectCall = target.object === 'Reflect' &&
            (method === 'set' || method === 'defineProperty')
          if (!objectCall && !reflectCall) continue
          const origin = originOfExpression(invocationArgs[0])
          if (origin === null) continue
          const def = originDefs.get(origin)
          if (def === undefined) continue
          const methods = def.methods ?? {}
          if (reflectCall || (objectCall && method === 'defineProperty')) {
            const key = expressionKey(invocationArgs[1])
            if (key !== null && !Object.hasOwn(methods, key)) continue
            return def
          }
          if (objectCall) {
            for (const source of invocationArgs.slice(1)) {
              const keys = objectKeys(source)
              if (keys === null) return def
              if (keys.some(key => Object.hasOwn(methods, key))) return def
            }
          }
        }
        return null
      }

      const containsSpreadArgument = (expression, seen = new Set()) => {
        if (expression === null || expression === undefined) return false
        if (expression.type === 'ChainExpression') return containsSpreadArgument(expression.expression, seen)
        if (expression.type === 'ArrayExpression') {
          return expression.elements.some(element => element === null || element.type === 'SpreadElement')
        }
        if (expression.type === 'ConditionalExpression') {
          return containsSpreadArgument(expression.consequent, seen) ||
            containsSpreadArgument(expression.alternate, seen)
        }
        if (expression.type === 'LogicalExpression') {
          return containsSpreadArgument(expression.left, seen) ||
            containsSpreadArgument(expression.right, seen)
        }
        if (expression.type !== 'Identifier') return false
        const variable = variableFor(expression)
        if (variable === null || seen.has(variable)) return false
        const nextSeen = new Set(seen)
        nextSeen.add(variable)
        for (const value of valueExpressions(variable)) {
          if (containsSpreadArgument(value, nextSeen)) return true
        }
        return false
      }

      const guardedEntriesFromExpressions = expressions => {
        const origins = new Set()
        for (const expression of expressions) {
          const value = expression?.type === 'SpreadElement' ? expression.argument : expression
          if (value === null || value === undefined) continue
          for (const origin of originsInValue(value)) origins.add(origin)
        }
        const entries = new Map()
        for (const origin of origins) {
          const def = originDefs.get(origin)
          if (def !== undefined) {
            entries.set(def.entry.operation + '|' + def.label, {
              entry: def.entry,
              symbol: def.label
            })
          }
        }
        if (entries.size === 0) {
          for (const entry of manifest) {
            entries.set(entry.operation + '|' + entry.owner, {
              entry,
              symbol: entry.owner
            })
          }
        }
        return [...entries.values()]
      }

      const guardedSpreadEntries = (callee, args) => {
        const targets = builtinTargetsOfExpression(callee)
        if (!targets.some(isGuardedMutationTarget)) return null
        let spread = args.some(arg => arg.type === 'SpreadElement')
        for (const target of targets) {
          if ((target.boundArgs ?? []).some(arg => arg.type === 'SpreadElement')) spread = true
          if (target.invoke === 'apply' && containsSpreadArgument(args[1])) spread = true
        }
        if (!spread) return null
        const expressions = [...args]
        for (const target of targets) expressions.push(...(target.boundArgs ?? []))
        return guardedEntriesFromExpressions(expressions)
      }

      const guardedInvocationEntries = (callee, args) => {
        const invocation = builtinInvocationFormOfExpression(callee)
        if (invocation === null) return null
        return guardedEntriesFromExpressions(args)
      }

      const guardedHelperKeys = new Map([
        ['Object', new Set(['assign', 'defineProperty', 'defineProperties'])],
        ['Reflect', new Set(['set', 'defineProperty'])]
      ])

      const isDirectGlobalBuiltinIdentifier = (node, name) => {
        if (node?.type !== 'Identifier' || node.name !== name) return false
        const variable = variableFor(node)
        return variable === null || variable.defs.length === 0
      }

      const isDirectCallCallee = node =>
        node?.parent?.type === 'CallExpression' && node.parent.callee === node

      const isDirectFactoryCall = node =>
        isDirectCallCallee(node) &&
        !node.parent.arguments.some(arg => arg.type === 'SpreadElement')

      const helperReferenceEntries = node => {
        let current = node
        while (current.parent && current.parent.type !== 'CallExpression') {
          current = current.parent
        }
        const expressions = current.parent?.type === 'CallExpression'
          ? current.parent.arguments
          : []
        return guardedEntriesFromExpressions(expressions)
      }

      const reportOrigin = (node, verb) => {
        const member = originMember(node)
        if (member === null || file === member.def.entry.owner) return
        report(node, member.def.entry, member.def.label + '.' + member.method, verb)
      }

      const walkScopes = (scope, visit) => {
        visit(scope)
        for (const child of scope.childScopes) walkScopes(child, visit)
      }

      return {
        MemberExpression (node) {
          const key = memberKey(node)
          const objectNames = builtinObjectNamesOfExpression(node.object)
          if (objectNames.size > 0) {
            let isHelper = node.computed
            let directName = null
            if (!node.computed && key !== null) {
              for (const objectName of objectNames) {
                if (guardedHelperKeys.get(objectName)?.has(key) === true) {
                  isHelper = true
                  if (isDirectGlobalBuiltinIdentifier(node.object, objectName)) {
                    directName = objectName
                  }
                }
              }
            }
            if (isHelper) {
              const directAllowed = !node.computed && directName !== null &&
                isDirectFactoryCall(node) &&
                guardedHelperKeys.get(directName)?.has(key) === true
              if (!directAllowed) {
                const verb = useVerb(node) ?? 'references'
                for (const item of helperReferenceEntries(node)) {
                  if (file !== item.entry.owner) {
                    report(node, item.entry, item.symbol, verb)
                  }
                }
              }
            }
          }
          const namespace = namespaceMember(node.object)
          if (namespace !== null) {
            const verb = useVerb(node)
            if (!node.computed) {
              if (key === null) return
              const target = targetFor(namespace.module, key)
              if (target !== null) {
                report(node, target.entry, target.symbol, verb ?? 'references')
                return
              }
              const factory = factoryIndex.find(item =>
                item.module === namespace.module && item.name === key)
              if (factory !== undefined) {
                const def = originDefs.get(factory.label)
                if (def !== undefined && file !== def.entry.owner) {
                  if (isDirectFactoryCall(node)) return
                  report(node, def.entry, def.label, verb ?? 'references')
                }
                return
              }
              return
            }
            const computedVerb = verb ?? 'references'
            if (key !== null) {
              const target = targetFor(namespace.module, key)
              if (target !== null) {
                report(node, target.entry, target.symbol, computedVerb)
                return
              }
              const factory = factoryIndex.find(item =>
                item.module === namespace.module && item.name === key)
              if (factory !== undefined) {
                const def = originDefs.get(factory.label)
                if (def !== undefined) report(node, def.entry, def.label, computedVerb)
                return
              }
            }
            const entries = manifest.filter(entry =>
              entry.owner === namespace.module ||
              (entry.origins ?? []).some(origin => origin.factory?.module === namespace.module))
            for (const entry of entries) report(node, entry, namespace.module, computedVerb)
            return
          }
          if (!node.computed) {
            if (!isDirectCallCallee(node) && parentVerb(node) === null) {
              const member = originMember(node)
              if (member !== null && file !== member.def.entry.owner) {
                report(node, member.def.entry, member.def.label + '.' + member.method, 'references')
              }
            }
            const verb = useVerb(node)
            const target = literalProjectionTarget(node)
            if (target !== null && file !== target.entry.owner) {
              report(node, target.entry, target.symbol, verb ?? 'references')
            }
            return
          }
          if (originOfExpression(node) !== null) return
          const origins = originsInValue(node.object)
          if (origins.size === 0) return
          const verb = useVerb(node) ?? 'references'
          for (const origin of origins) {
            const def = originDefs.get(origin)
            if (def === undefined || file === def.entry.owner) continue
            report(node, def.entry, def.label + '.' + (key ?? '[...]'), verb)
          }
        },
        Property (node) {
          if (node.parent?.type !== 'ObjectExpression' || !isStoredWrapper(node.parent)) return
          const stored = storedTargetOfExpression(node.value)
          if (stored === null || file === stored.entry.owner) return
          report(node.value, stored.entry, stored.symbol, 'stores')
        },
        ArrayExpression (node) {
          if (!isStoredWrapper(node)) return
          for (const element of node.elements) {
            if (element === null || element.type === 'SpreadElement') continue
            const stored = storedTargetOfExpression(element)
            if (stored === null || file === stored.entry.owner) continue
            report(element, stored.entry, stored.symbol, 'stores')
          }
        },
        CallExpression (node) {
          const factoryInvocation = factoryInvocationOfExpression(node.callee)
          if (factoryInvocation !== null && file !== factoryInvocation.entry.owner) {
            report(node.callee, factoryInvocation.entry, factoryInvocation.label, 'calls')
          }
          if (factoryInvocation === null &&
            node.arguments.some(arg => arg.type === 'SpreadElement')) {
            const label = factoryCallLabel(node.callee)
            if (label !== null) {
              const factoryDef = originDefs.get(label)
              if (factoryDef !== undefined && file !== factoryDef.entry.owner) {
                report(node, factoryDef.entry, factoryDef.label, 'calls')
              }
            }
          }
          const def = originMutationCall(node.callee, node.arguments)
          if (def !== null && file !== def.entry.owner) {
            report(node, def.entry, def.label, 'mutates')
          }
          if (def === null) {
            const fallbackEntries = guardedSpreadEntries(node.callee, node.arguments) ??
              guardedInvocationEntries(node.callee, node.arguments)
            if (fallbackEntries !== null) {
              for (const item of fallbackEntries) {
                if (file !== item.entry.owner) {
                  report(node, item.entry, item.symbol, 'mutates')
                }
              }
            }
          }
          if (node.callee.type === 'ConditionalExpression' ||
            node.callee.type === 'LogicalExpression' ||
            node.callee.type === 'SequenceExpression') {
            const target = plainTargetOfExpression(node.callee)
            if (target !== null && file !== target.entry.owner) {
              report(node.callee, target.entry, target.symbol, 'calls')
            }
          }
          reportOrigin(node.callee, 'calls')
        },
        AssignmentExpression (node) {
          if (node.left.type === 'MemberExpression') {
            const stored = storedTargetOfExpression(node.right)
            if (stored !== null && file !== stored.entry.owner) {
              report(node.right, stored.entry, stored.symbol, 'stores')
            }
          }
          reportOrigin(node.left, 'writes')
        },
        UpdateExpression (node) {
          reportOrigin(node.argument, 'mutates')
        },
        UnaryExpression (node) {
          if (node.operator === 'delete') reportOrigin(node.argument, 'mutates')
        },
        'Program:exit' (node) {
          const rootScope = sourceCode.getScope(node)
          walkScopes(rootScope, scope => {
            for (const variable of scope.variables) {
              const target = aliasTarget(variable)
              if (target !== null && file !== target.entry.owner) {
                for (const reference of variable.references) {
                  if (writesBindingDirectly(reference.identifier)) continue
                  const verb = useVerb(reference.identifier) ?? 'references'
                  report(reference.identifier, target.entry, target.symbol, verb)
                }
              }
              const factoryLabel = factoryOfVariable(variable)
              if (factoryLabel !== null) {
                const factoryDef = originDefs.get(factoryLabel)
                if (factoryDef !== undefined && file !== factoryDef.entry.owner) {
                  for (const reference of variable.references) {
                    if (writesBindingDirectly(reference.identifier)) continue
                    if (isDirectFactoryCall(reference.identifier)) continue
                    const verb = useVerb(reference.identifier) ?? 'references'
                    report(reference.identifier, factoryDef.entry, factoryDef.label, verb)
                  }
                }
              }
              const method = originMethodOfVariable(variable)
              if (method !== null) {
                if (file === method.def.entry.owner) continue
                for (const reference of variable.references) {
                  if (writesBindingDirectly(reference.identifier)) continue
                  const verb = useVerb(reference.identifier)
                  if (verb === null) continue
                  report(reference.identifier, method.def.entry, method.def.label + '.' + method.method, verb)
                }
                continue
              }
              if (target !== null) continue
              if (originOfVariable(variable) !== null) continue
              const candidates = new Map()
              for (const projection of destructuredProjectionsOfVariable(variable)) {
                const receiverOrigin = originOfExpression(projection.receiver)
                if (receiverOrigin !== null) {
                  const def = originDefs.get(receiverOrigin)
                  if (def !== undefined) {
                    const methods = def.methods ?? {}
                    const key = projection.key
                    if (key !== null && Object.hasOwn(methods, key)) {
                      candidates.set(def.entry.operation + '|' + def.label + '.' + key, {
                        entry: def.entry,
                        symbol: def.label + '.' + key
                      })
                    } else {
                      const symbol = def.label + '.' + (key ?? '[...]')
                      candidates.set(def.entry.operation + '|' + symbol, {
                        entry: def.entry,
                        symbol
                      })
                    }
                  }
                  continue
                }
                const namespace = namespaceMember(projection.receiver)
                if (namespace !== null) {
                  if (projection.key !== null) {
                    const target = targetFor(namespace.module, projection.key)
                    if (target !== null) {
                      candidates.set(target.entry.operation + '|' + target.symbol, {
                        entry: target.entry,
                        symbol: target.symbol
                      })
                      continue
                    }
                    const factory = factoryIndex.find(item =>
                      item.module === namespace.module && item.name === projection.key)
                    if (factory !== undefined) continue
                  }
                  const entries = manifest.filter(entry =>
                    entry.owner === namespace.module ||
                    (entry.origins ?? []).some(origin => origin.factory?.module === namespace.module))
                  for (const entry of entries) {
                    candidates.set(entry.operation + '|' + namespace.module, {
                      entry,
                      symbol: namespace.module
                    })
                  }
                  continue
                }
                if (projection.key !== null &&
                  originOfExpression(memberProjection(projection.receiver, projection.key)) !== null) {
                  continue
                }
                for (const contained of originsInValue(projection.receiver)) {
                  const def = originDefs.get(contained)
                  if (def === undefined) continue
                  const symbol = def.label + '.' + (projection.key ?? '[...]')
                  candidates.set(def.entry.operation + '|' + symbol, {
                    entry: def.entry,
                    symbol
                  })
                }
              }
              for (const reference of variable.references) {
                if (writesBindingDirectly(reference.identifier)) continue
                const verb = useVerb(reference.identifier)
                if (verb === null) continue
                for (const candidate of candidates.values()) {
                  if (file !== candidate.entry.owner) {
                    report(reference.identifier, candidate.entry, candidate.symbol, verb)
                  }
                }
              }
            }
          })
        }
      }
    }
  }
}
