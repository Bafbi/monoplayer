// #1016: the dial follows the record, and a lookup that failed refuses the dial.
//
// Seam: a loopback listener, and an offline leg whose resolver is a fixture. The row's
// address is a name that resolves to the listener, so a socket on the listener proves the
// record was followed and a dial at the row's address proves it was not. No auth, no
// custody, no network: the resolver is a function this file writes, and the row's port is
// not 25565, so the library's own lookup is not what answers here.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'

import { createOfflineBackendLeg } from '../../src/legs/live-backend.js'

// A listener that accepts and says nothing. Nothing here speaks the protocol, so the leg's
// connect() never settles on its own: a case reads the accepted sockets and ends the leg.
async function listener () {
  const sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    accepted: () => sockets.size,
    close: () => {
      for (const socket of sockets) socket.destroy()
      return new Promise(resolve => server.close(resolve))
    }
  }
}

// Wait until the listener has a socket, or fail: a dial is asynchronous, and a fixed sleep
// is a slow machine's failing case.
async function accepted (peer, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (peer.accepted() > 0) return true
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return false
}

function recorded () {
  const lines = []
  return { lines, log: (event, fields = {}) => lines.push({ event, ...fields }) }
}

test('#1016 the dial follows the record, and the row keeps the host it was offered under', async () => {
  const peer = await listener()
  const { lines, log } = recorded()
  // The record's target is the listener. A name here would leave the case to a real
  // lookup, which is the one thing this file must never do.
  const record = { host: '127.0.0.1', port: peer.port }
  const leg = createOfflineBackendLeg({
    host: 'funblocks.fr',
    // Not 25565: the record is what a dial follows, whatever port the row names.
    port: 25566,
    allowNonLoopback: true,
    connectTimeoutMs: 5000,
    log,
    resolveAddress: async ({ host, port }) => {
      assert.deepEqual({ host, port }, { host: 'funblocks.fr', port: 25566 }, 'the resolver is asked for the row')
      return {
        host: record.host,
        port: record.port,
        srv: { record: '_minecraft._tcp.funblocks.fr', target: record.host, port: record.port, priority: 0, weight: 5 },
        refusal: null
      }
    }
  })
  try {
    leg.connect().catch(() => {})
    assert.equal(await accepted(peer), true, 'the socket reached the address the record named')
    const dialled = lines.find(line => line.event === 'backendDialAddress')
    assert.ok(dialled, 'a dial that followed a record says so')
    assert.equal(dialled.host, 'funblocks.fr', 'the record names the row it was dialled for')
    assert.equal(dialled.port, 25566)
    assert.equal(dialled.dialHost, record.host)
    assert.equal(dialled.dialPort, record.port)
    assert.equal(dialled.srvRecord, '_minecraft._tcp.funblocks.fr')
    // The body the claim keeps is the row, not the record: one body, one cache (#260, #265).
    assert.deepEqual(leg.target, { host: 'funblocks.fr', port: 25566 })
  } finally {
    leg.end()
    await peer.close()
  }
})

test('#1016 a lookup that failed refuses the dial, and names the record to fix', async () => {
  const peer = await listener()
  const { lines, log } = recorded()
  const leg = createOfflineBackendLeg({
    host: 'funblocks.fr',
    port: 25565,
    allowNonLoopback: true,
    connectTimeoutMs: 5000,
    log,
    resolveAddress: async () => ({
      host: 'funblocks.fr',
      port: 25565,
      srv: null,
      refusal: { reason: 'srv_lookup_failed', record: '_minecraft._tcp.funblocks.fr', detail: 'ESERVFAIL' }
    })
  })
  try {
    await assert.rejects(leg.connect(), error => {
      assert.equal(error.code, 'srv_unresolved', 'the claim path reports this word, not a bare connect failure')
      assert.equal(error.srvRecord, '_minecraft._tcp.funblocks.fr')
      assert.equal(error.srvReason, 'srv_lookup_failed')
      return true
    })
    assert.equal(peer.accepted(), 0, 'the dead host the row named was never dialled in silence')
    const refused = lines.find(line => line.event === 'backendDialRefused')
    assert.ok(refused, 'the refusal is a record, not a missing one')
    assert.equal(refused.srvRecord, '_minecraft._tcp.funblocks.fr')
    assert.equal(refused.reason, 'srv_lookup_failed')
  } finally {
    leg.end()
    await peer.close()
  }
})

test('#1016 a resolver that throws refuses the dial the same way', async () => {
  const leg = createOfflineBackendLeg({
    host: 'funblocks.fr',
    port: 25565,
    allowNonLoopback: true,
    connectTimeoutMs: 5000,
    resolveAddress: async () => { throw new Error('the resolver is not here') }
  })
  try {
    await assert.rejects(leg.connect(), error => error.code === 'srv_unresolved')
  } finally {
    leg.end()
  }
})

test('#1016 a leg with no resolver dials the address it was given', async () => {
  const peer = await listener()
  const { lines, log } = recorded()
  const leg = createOfflineBackendLeg({
    host: '127.0.0.1',
    port: peer.port,
    connectTimeoutMs: 5000,
    log,
    resolveAddress: null
  })
  try {
    leg.connect().catch(() => {})
    assert.equal(await accepted(peer), true, 'a leg built without a resolver dials as it always did')
    assert.equal(lines.filter(line => line.event === 'backendDialAddress').length, 0, 'nothing was followed')
  } finally {
    leg.end()
    await peer.close()
  }
})

test('#1016 a second connect during the ask is one dial, not two sockets', async () => {
  const peer = await listener()
  let asks = 0
  let release = () => {}
  // The ask is held open, so both connects land in the window where no socket exists yet.
  const held = new Promise(resolve => { release = resolve })
  const leg = createOfflineBackendLeg({
    host: 'funblocks.fr',
    port: 25566,
    allowNonLoopback: true,
    connectTimeoutMs: 5000,
    resolveAddress: async () => {
      asks += 1
      await held
      return { host: '127.0.0.1', port: peer.port, srv: null, refusal: null }
    }
  })
  try {
    const first = leg.connect()
    const second = leg.connect()
    // The dial never settles on its own: nothing here speaks the protocol, so the socket is
    // reset when the case ends, and that rejection is the case's own.
    first.catch(() => {})
    second.catch(() => {})
    assert.equal(second, first, 'the second claim waits on the dial the first one started')
    release()
    assert.equal(await accepted(peer), true, 'one socket opened')
    assert.equal(asks, 1, 'and the resolver was asked once')
  } finally {
    leg.end()
    await peer.close()
  }
})
