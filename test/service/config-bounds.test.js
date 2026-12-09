// #1167: every key in `config.bounds` is a count of entries one holder may keep, so
// loadConfig refuses a value that is not a positive integer and names the key and the
// value as written. Before this the section was merged unread, except for maxPacks (#1123):
// the state cache reads whatever it is handed, and its trims compare a size against one of
// these values, so a value that is not a number left every comparison false and that domain
// grew instead of the lane refusing to start.
//
// The keys are read from DEFAULT_CONFIG.bounds rather than written out here, so a key
// that joins the section is covered by the three cases below without a second edit. No
// key today is something other than a count, and the default case is where that claim is
// checked: a non-count default fails it with the key named, which is the point at which
// this file would have to declare the exception and say why it is outside the rule.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_CONFIG, loadConfig } from '../../src/service/monoplayer.js'
import { createStateCache } from '../../src/core/state-cache.js'

const KEYS = Object.keys(DEFAULT_CONFIG.bounds)

// The values a document can hold that are not a positive integer count. A numeric string
// is here because it coerces inside the cache and behaves, so the lane loses the bound it
// was written with and says nothing; the rest make the comparison false.
const NOT_A_COUNT = [0, -1, 2.5, '8', 'many', null, true, NaN, Infinity, undefined, {}, []]

test('#1167 every bound has a default that bounds something, because every key is a count', () => {
  assert.ok(KEYS.length > 0, 'the section has keys to check')
  for (const key of KEYS) {
    const value = loadConfig().bounds[key]
    assert.ok(Number.isInteger(value) && value >= 1,
      'config.bounds.' + key + ' defaults to a positive integer, got ' + String(value))
  }
})

// The other end of the default: a bound an operator moves is the one they wrote, not the
// compiled one, so a refusal above cannot be about a key nobody can set.
test('#1167 loadConfig keeps a bound the document sets', () => {
  for (const key of KEYS) {
    assert.equal(loadConfig({ bounds: { [key]: 7 } }).bounds[key], 7, 'config.bounds.' + key)
  }
})

test('#1167 loadConfig refuses a bound that is not a positive integer, naming the key and the value', () => {
  for (const key of KEYS) {
    for (const value of NOT_A_COUNT) {
      assert.throws(
        () => loadConfig({ bounds: { [key]: value } }),
        error => {
          assert.ok(error instanceof TypeError, key + ' = ' + String(value) + ' is a TypeError')
          assert.match(error.message, new RegExp('config\\.bounds\\.' + key),
            'the sentence names the key: ' + error.message)
          return true
        },
        key + ' = ' + String(value) + ' is refused'
      )
    }
  }
})

// The value as the operator wrote it, which is what tells a numeric string from the number
// it becomes. A port has this sentence already (#891); a bound is the same sentence.
test('#1167 the refusal quotes the value as it was written', () => {
  assert.match(refusal('maxPrefix', '8192'), /config\.bounds\.maxPrefix .*, got "8192"/)
  assert.match(refusal('maxGeneric', 0), /config\.bounds\.maxGeneric .*, got 0/)
  assert.match(refusal('maxInventories', null), /config\.bounds\.maxInventories .*, got null/)
  // An object and an array are spelled as the document spells them: `String([])` is the empty
  // string, so the sentence would otherwise end at `got `.
  assert.match(refusal('maxChunks', []), /config\.bounds\.maxChunks .*, got \[\]/)
  assert.match(refusal('maxBlocks', { value: 2048 }), /config\.bounds\.maxBlocks .*, got \{"value":2048\}/)
})

function refusal (key, value) {
  try {
    loadConfig({ bounds: { [key]: value } })
  } catch (error) {
    return error.message
  }
  throw new Error('config.bounds.' + key + ' = ' + String(value) + ' was accepted')
}

// Why loadConfig is the only place this can be caught: the cache takes whatever it is
// handed. Seven frames into a ring whose bound is the text 'many' is seven frames held,
// because 'many' compares greater than nothing. The lane keeps every frame a client would
// have been replayed and says nothing, which is the memory the bound exists to cap.
test('#1167 the cache holds every frame past a bound that is not a number, which is the drift the refusal prevents', () => {
  const cache = createStateCache({ maxGeneric: 'many' })
  cache.forceWarm()
  for (let index = 0; index < 7; index++) {
    cache.push('play', 'sound_effect', Buffer.from([index]), {})
  }
  const stats = cache.stats()
  assert.equal(stats.sizes.generic, 7, 'the ring kept all seven')
  assert.equal(stats.metrics.overflows.generic, 0, 'and counted no overflow to say so')
})
