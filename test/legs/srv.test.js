// #1016: where a Minecraft address points, when the host is a name. The lookup is a
// DNS query, so every case here answers it from a fixture: the gate reaches no network,
// and a live answer would make a case depend on somebody's zone file.
//
// The three outcomes are the three facts a dial needs: a record to follow, no record
// (dial what the operator wrote), and a resolver that failed (refuse, and name the
// record). The rules this file holds are src/legs/srv.js's header.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  chooseSrvTarget,
  createSrvResolver,
  needsLookup,
  SRV_PREFIX,
  SRV_UNRESOLVED,
  srvNameFor,
  srvRefusalOf
} from '../../src/legs/srv.js'

const FUNBLOCKS = [
  { name: 'play.funblocks.fr', port: 25565, priority: 0, weight: 5 }
]

// One resolver over a fixture. `asked` is the name it was asked for, so a case can read
// which record a refusal names. `random` is pinned, because the weight rule is random.
function fixture ({ answer = FUNBLOCKS, code = null, hang = false, timeoutMs = 2000, random = () => 0 } = {}) {
  const asked = []
  const querySrv = name => {
    asked.push(name)
    if (hang) return new Promise(() => {})
    if (code !== null) {
      const error = new Error('the fixture refuses ' + name)
      error.code = code
      throw error
    }
    return Promise.resolve(typeof answer === 'function' ? answer(name) : answer)
  }
  return { asked, resolve: createSrvResolver({ querySrv, timeoutMs, random }) }
}

test('#1016 a record is the name the lookup asks for', () => {
  assert.equal(SRV_PREFIX, '_minecraft._tcp.')
  assert.equal(srvNameFor('funblocks.fr'), '_minecraft._tcp.funblocks.fr')
  // DNS reads a trailing dot as the root label, so it names the same record.
  assert.equal(srvNameFor('funblocks.fr.'), '_minecraft._tcp.funblocks.fr')
  // A bracketed IPv6 host is written the way a URL writes one.
  assert.equal(srvNameFor('[2001:db8::1]'), '_minecraft._tcp.2001:db8::1')
})

test('#1016 an address that is already a machine has nothing to look up', () => {
  for (const host of ['216.24.57.1', '2001:db8::1', '[2001:db8::1]', 'localhost', 'LocalHost', '', null]) {
    assert.equal(needsLookup(host), false, String(host))
  }
  for (const host of ['funblocks.fr', 'paper.monoplayer-gate-b.svc.cluster.local', 'paper']) {
    assert.equal(needsLookup(host), true, host)
  }
})

test('#1016 a record is what the dial uses, and the row keeps its own host', async () => {
  const { asked, resolve } = fixture()
  const answer = await resolve({ host: 'funblocks.fr', port: 25565 })
  assert.deepEqual(asked, ['_minecraft._tcp.funblocks.fr'], 'one query, for the record the row names')
  assert.deepEqual(answer, {
    host: 'play.funblocks.fr',
    port: 25565,
    srv: {
      record: '_minecraft._tcp.funblocks.fr',
      target: 'play.funblocks.fr',
      port: 25565,
      priority: 0,
      weight: 5
    },
    refusal: null
  })
})

test('#1016 a record that changes needs no rewrite: the answer is read, never stored', async () => {
  const first = fixture()
  const second = fixture({ answer: [{ name: 'blue.funblocks.fr', port: 25566, priority: 0, weight: 0 }] })
  assert.equal((await first.resolve({ host: 'funblocks.fr', port: 25565 })).host, 'play.funblocks.fr')
  assert.equal((await second.resolve({ host: 'funblocks.fr', port: 25565 })).host, 'blue.funblocks.fr')
})

test('#1016 no record dials the address the operator wrote', async () => {
  // The two codes a resolver answers an absent record with: a name with no SRV record,
  // and a name that does not exist. Both are an answer, and both dial the row.
  for (const code of ['ENODATA', 'ENOTFOUND', 'ENONAME']) {
    const { resolve } = fixture({ code })
    assert.deepEqual(await resolve({ host: 'paper.monoplayer-gate-b.svc.cluster.local', port: 25565 }), {
      host: 'paper.monoplayer-gate-b.svc.cluster.local',
      port: 25565,
      srv: null,
      refusal: null
    }, code)
  }
})

test('#1016 a lookup that failed refuses the dial instead of dialling the dead host', async () => {
  const { resolve } = fixture({ code: 'ESERVFAIL' })
  const answer = await resolve({ host: 'funblocks.fr', port: 25565 })
  assert.equal(answer.host, 'funblocks.fr', 'the refusal still names what it refused to dial')
  assert.equal(answer.port, 25565)
  assert.equal(answer.srv, null)
  assert.deepEqual(answer.refusal, {
    reason: 'srv_lookup_failed',
    // The one fact the repair needs: the record whose absence or breakage stopped the dial.
    record: '_minecraft._tcp.funblocks.fr',
    detail: 'ESERVFAIL'
  })
})

test('#1016 a resolver that never answers is refused by name, and bounded', async () => {
  const { resolve } = fixture({ hang: true, timeoutMs: 5 })
  const answer = await resolve({ host: 'funblocks.fr', port: 25565 })
  assert.equal(answer.refusal.reason, 'srv_lookup_timeout')
  assert.equal(answer.refusal.record, '_minecraft._tcp.funblocks.fr')
})

test('#1016 a record of "." is the name saying there is no service here', async () => {
  const { resolve } = fixture({ answer: [{ name: '.', port: 0, priority: 0, weight: 0 }] })
  const answer = await resolve({ host: 'funblocks.fr', port: 25565 })
  assert.equal(answer.refusal.reason, 'srv_no_service')
  assert.equal(answer.refusal.record, '_minecraft._tcp.funblocks.fr')
})

test('#1016 a record a dial cannot take is a refusal, not a silent literal', async () => {
  for (const answer of [
    [{ name: 'play.funblocks.fr', port: 0, priority: 0, weight: 0 }],
    [{ name: '', port: 25565, priority: 0, weight: 0 }],
    [{ name: 'play.funblocks.fr', port: 25565, priority: -1, weight: 0 }],
    [{ name: 'play.funblocks.fr', port: '25565', priority: 0, weight: 0 }]
  ]) {
    const { resolve } = fixture({ answer })
    assert.equal((await resolve({ host: 'funblocks.fr', port: 25565 })).refusal.reason, 'srv_unusable', JSON.stringify(answer))
  }
})

test('#1016 an IP is dialled without a query, so a loopback rung reaches no network', async () => {
  const asked = []
  const resolve = createSrvResolver({
    querySrv: name => { asked.push(name); throw new Error('a query is the one thing this case forbids') }
  })
  assert.deepEqual(await resolve({ host: '127.0.0.1', port: 25565 }), {
    host: '127.0.0.1', port: 25565, srv: null, refusal: null
  })
  assert.deepEqual(asked, [])
})

test('#1016 the lowest priority wins, and weight breaks the tie', () => {
  const records = [
    { name: 'far.example.net', port: 25565, priority: 10, weight: 100 },
    { name: 'near.example.net', port: 25566, priority: 0, weight: 0 }
  ]
  assert.equal(chooseSrvTarget(records).target.host, 'near.example.net', 'priority outranks weight')
  // RFC 2782: a heavier record is chosen more often, and a zero weight is still chosen
  // when every record at that priority weighs nothing.
  const even = [
    { name: 'a.example.net', port: 25565, priority: 0, weight: 0 },
    { name: 'b.example.net', port: 25565, priority: 0, weight: 0 }
  ]
  assert.equal(chooseSrvTarget(even).target.host, 'a.example.net')
  const weighted = [
    { name: 'heavy.example.net', port: 25565, priority: 0, weight: 9 },
    { name: 'light.example.net', port: 25565, priority: 0, weight: 1 }
  ]
  assert.equal(chooseSrvTarget(weighted, { random: () => 0 }).target.host, 'heavy.example.net')
  assert.equal(chooseSrvTarget(weighted, { random: () => 0.95 }).target.host, 'light.example.net')
})

test('#1016 a record name keeps no root dot, because a socket takes a name, not a zone', () => {
  assert.equal(chooseSrvTarget([{ name: 'play.funblocks.fr.', port: 25565, priority: 0, weight: 0 }]).target.host,
    'play.funblocks.fr')
})

test('#1016 a refused dial carries the code and the record, and one reader names them', () => {
  const refused = Object.assign(new Error('backend dial refused'), {
    code: SRV_UNRESOLVED,
    srvReason: 'srv_lookup_failed',
    srvRecord: '_minecraft._tcp.funblocks.fr'
  })
  assert.deepEqual(srvRefusalOf(refused), { reason: 'srv_lookup_failed', record: '_minecraft._tcp.funblocks.fr' })
  // A connect that failed for any other cause is not this refusal, and the claim reports it
  // as the connect failure it is.
  assert.equal(srvRefusalOf(new Error('connect ECONNREFUSED 127.0.0.1:25565')), null)
  assert.equal(srvRefusalOf(null), null)
})
