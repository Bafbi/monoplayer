// The gate's resolve step (#540). `node --check` parses, so a read of a name no
// enclosing scope declares passes it: a `const` declared inside one `try` and read
// from the next one threw `ReferenceError: transferDial is not defined` on every
// reconnect that connected, and it passed the gate for a day. ESLint resolves
// scopes, and `no-undef` is the rule that fails on that read.
//
// `no-unused-vars` reads the same graph the other way (#1057): a declaration
// nothing reads resolves perfectly, so `no-undef` has nothing to say about it, and
// the class piled up unseen. The options below are this tree's, not the rule's
// defaults:
//
//   `args: 'none'` because the default, `after-used`, fails on a parameter a
//   signature keeps for its caller: the call-in tables a test pins
//   (`src/legs/live-front.js`, `test/service/wire-leg-to-core.test.js`), a fake
//   that mirrors a real leg's contract (`src/legs/fake-legs.js`), and the
//   `(where, term)` builders under `test/tooling/`.
//   `ignoreRestSiblings: true` because five `const { key, ...rest } = object`
//   destructures bind the omitted key on purpose, and one of them asserts it is
//   excluded (`test/ladder/capture-config.test.js`).
//   `caughtErrors: 'all'` is the rule's default and it stays: this tree writes the
//   bindingless `catch {` far more often than a bound one, so a binding it never
//   reads is the outlier, not the shape.
//
// A style rule still stays out. It would fire on the tree's deliberate shape, and
// the gate would then report a preference instead of a bug.
import globals from 'globals'

// One home for the options, so the file block below and the one deferral cannot
// drift: #1057 measured the tree under these, and a second copy is how they would
// disagree without a test noticing.
const UNUSED_VARS_OPTIONS = {
  vars: 'all',
  args: 'none',
  caughtErrors: 'all',
  ignoreRestSiblings: true
}

export default [
  // htmx ships minified and the front serves it verbatim. The `find` stage beside
  // this one still parses it.
  { ignores: ['src/panel/public/vendor/**'] },
  {
    files: ['src/**/*.js', 'src/**/*.mjs', 'test/**/*.js', 'test/**/*.mjs', 'tools/**/*.js', 'tools/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node }
    },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['error', UNUSED_VARS_OPTIONS]
    }
  },
  {
    // #1087: two locals in the loopback rung that nothing reads, deferred because
    // three other rows hold that file. Naming the bindings keeps the rule on for
    // the rest of it, where a file-level 'off' over the largest file in the tree
    // would hide the next declaration nothing reads.
    files: ['src/ladder/loopback.js'],
    rules: {
      'no-unused-vars': ['error', {
        ...UNUSED_VARS_OPTIONS,
        varsIgnorePattern: '^(entityFront|entityBackend)$'
      }]
    }
  },
  {
    // The panel's page script runs in a browser, so the Node identity of `document`
    // is a global this block adds rather than one the block above lacks.
    files: ['src/panel/public/**/*.js'],
    languageOptions: { globals: { ...globals.browser } }
  }
]
