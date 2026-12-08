// #1022: a spectator's own movement and rotation reach the entity that represents it, and
// the front's two counts say which of its frames were used and which were dropped.
//
// The front's serverbound handler receives every frame a client sends. A spectator's frames
// reach no core pipeline (#269): it may not drive the body, speak as the puppet, or answer a
// dialog for it. The one thing the leg keeps is the frame that says where that client is,
// because the proxy draws it for the body's other channels as a virtual player (#636). The
// frame itself is still never forwarded, and the pose is the only thing that leaves the leg.
//
// The rule is a list, not a filter with a gap. `POSE_FRAME_NAMES` (src/core/relay.js) is the
// list and `test/core/relay.test.js` is where its contents are pinned. This file drives the
// leg with every name in it, so a name added to that list is covered here without an edit and
// a name removed from it stops being a frame this test expects the leg to read.
//
// The two counts partition the frames one spectator sends. `spectatorFramesUsed` is a frame
// whose pose the core was handed; `spectatorFramesDropped` is one that went nowhere. A frame
// counted in both is the reading #1022 exists to prevent: the frames the lane keeps would read
// as the frames it refuses.
//
// Seam: the offline front leg, a real loopback client, and the leg's own `spectate()` call,
// which is the call the picker's Spectate verb makes. The spectator branch of the serverbound handler is
// reached only by a socket that holds a spectator channel, so nothing stands in for the socket.
// The call-in is where the leg hands the pose on, so the assertion reads what the core would be
// handed and the counts an operator charts, not a source line.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import mc from 'minecraft-protocol'

import { createOfflineFrontLeg } from '../../src/legs/live-front.js'
import { offlineUuid } from '../../src/legs/offline-identity.js'
import { POSE_FRAME_NAMES } from '../../src/core/relay.js'

const VERSION = '26.1'
const NAME = 'Probe'
const BODY = 'sky'

// One configuration frame a body's cache can hold, so a spectator's landing has something to
// write. The client decodes what the leg writes, so the payload is a real one.
const ONE_CONFIG_FRAME = [{
  name: 'feature_flags',
  buffer: mc.createSerializer({ state: 'configuration', isServer: true, version: VERSION })
    .createPacketBuffer({ name: 'feature_flags', params: { features: ['minecraft:test'] } })
}]

// The phase a picker lane serves before the dialog. An empty list is a lane with something to
// say that resolves to no frame, and the client is closed at login (#820).
const PICKER_BASELINE = { version: VERSION, replayFrames: ONE_CONFIG_FRAME }

// One frame per name in the list, carrying the fields that name has. A frame the version does
// not have, or one carrying only fields the name does not, would fail the client's own
// serializer and prove nothing.
const POSE_FRAME = {
  position: { x: 1.5, y: 64, z: -3.5, flags: { onGround: true } },
  position_look: { x: 2.5, y: 65, z: -4.5, yaw: 90, pitch: -10, flags: { onGround: true } },
  look: { yaw: 45, pitch: 12, flags: { onGround: true } }
}

// A real frame that names no position and no rotation. The list is what decides this one is
// dropped, and the frame is the library's own chat line, so a name the version does not have
// cannot make the test pass by sending nothing.
const CHAT = 'a spectator cannot speak'

async function settleUntil (read, label, timeoutMs = 10_000) {
  const started = Date.now()
  while (!read()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for ' + label)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

// One leg, one logged-in picker client, and the records the leg wrote. The client is closed
// before the leg, because a leg that closes first ends it from the far side.
async function withSpectator ({ poseReader = true } = {}, run) {
  const lines = []
  const clientErrors = []
  const leg = createOfflineFrontLeg({
    host: '127.0.0.1',
    port: 0,
    version: VERSION,
    offlineWhitelist: [offlineUuid(NAME)],
    configurationBaseline: PICKER_BASELINE,
    pickerServers: () => ({ source: 'allowed', reason: null, rows: [{ name: BODY + ':25565' }] }),
    // The body's cached configuration: the frames a spectator's landing replays (#737).
    getSnapshotConfig: () => ONE_CONFIG_FRAME,
    wireMode: 'off',
    log: (event, fields) => lines.push({ event, fields })
  })
  const poses = []
  const serverbound = []
  let bot = null
  try {
    const { port } = await leg.listen()
    // The core's two answers: this login joins the picker, and the lane serves the body the
    // verb names and has it up.
    leg.setLoginStartHandler(() => ({ allowed: true, picker: true }))
    leg.setSpectateBody(({ server }) => ({ watching: true, body: server }))
    // The body's play state for the landing. A spectator that reaches play with no answer
    // from this call-in is ended there (`no_spectator_sink`), so a lane that never wires it
    // has no connection left to send a frame on.
    leg.setSpectatorAttach(() => ({ watching: true, frames: 0, replayed: 0 }))
    if (poseReader) leg.setSpectatorPose(payload => poses.push(payload))
    // Every frame the driver branch would hand the core. A spectator's frame must never reach
    // it, so this list is asserted empty rather than read for one name.
    leg.setServerboundHandler(payload => serverbound.push(payload))
    bot = mc.createClient({
      host: '127.0.0.1', port, username: NAME, version: VERSION, auth: 'offline', keepAlive: false
    })
    // A connection the lane closed from its side would otherwise fail the run as an unhandled
    // error event, which names no test.
    bot.on('error', error => clientErrors.push(String(error?.message ?? error)))
    // The leg admits a login inside its own synchronous window, before it writes the login
    // success that moves the client into configuration. A Spectate called in between hands the
    // client a configuration frame it decodes as a login one, so the wait is for both facts:
    // the admit, and the client's own phase.
    const states = []
    bot.on('state', next => states.push(next))
    // The picker's dialog is the last frame the leg's login handling writes, and it is
    // written after the leg's own client is in the configuration phase. Waiting for the
    // leg's admit and the bot's phase alone is a race: the phase flips when the bot reads
    // the login success, which is before the leg has finished serving the lane.
    const dialogs = []
    bot.on('packet', (data, meta) => { if (meta?.name === 'show_dialog') dialogs.push(meta.name) })
    await settleUntil(
      () => leg.metrics.allowed === 1 && states.includes('configuration') && dialogs.length === 1,
      "the login the leg admitted in the client's configuration phase, with the picker served"
    )
    const landed = leg.spectate({ username: NAME, body: BODY, server: BODY })
    assert.equal(landed.watching, true, 'the spectator lands, so the client holds a spectator channel: ' + JSON.stringify(landed))
    // The landing ends the client's phase itself, and the spectator branch of the serverbound
    // handler is reached only once the client is in play.
    await settleUntil(() => bot.state === 'play', "the client's play state")
    return await run({ leg, bot, lines, poses, serverbound, clientErrors })
  } finally {
    // The socket goes first: the library's own end() waits out its close timeout for an answer
    // from a lane that has nothing left to say.
    try { bot?.socket?.destroy() } catch { /* the client was already gone */ }
    await leg.close()
  }
}

const fieldsOf = (lines, event) => lines
  .filter(line => line.event === event)
  .map(line => line.fields)

test('#1022 every pose frame a spectator sends is used: the call-in gets it and the frame is not counted as dropped', async () => {
  await withSpectator({}, async ({ leg, bot, lines, poses, serverbound, clientErrors }) => {
    const channels = leg.channels
    assert.equal(channels.length, 1, 'the landed client holds one channel')
    assert.equal(channels[0].role, 'spectator')

    for (const [index, name] of POSE_FRAME_NAMES.entries()) {
      assert.ok(POSE_FRAME[name] !== undefined, 'the fixture sends every name in the list: ' + name)
      const sent = POSE_FRAME[name]
      bot.write(name, sent)
      await settleUntil(() => poses.length === index + 1, 'the pose call-in for ' + name)
      const pose = poses[index]
      // The frame's own fields, on the channel that holds this client: the pose is attributed
      // to the player whose movement it is.
      assert.equal(pose.name, name)
      assert.equal(pose.channel, channels[0].id)
      // The fields this name carries, read off the decoded frame the leg handed on. The
      // packet's other fields are the version's own and not this test's to pin.
      for (const [field, value] of Object.entries(sent)) {
        if (field === 'flags') continue
        assert.equal(pose.data[field], value, name + "'s " + field)
      }
    }

    // The two counts are a partition of the frames this client sent. Read after the call-in, so
    // a frame the leg used is counted as used by the time the core has it. The records and the
    // counters are the same decision, so one is read against the other: a count that disagrees
    // with the lines is a counter a second site moves.
    const used = fieldsOf(lines, 'spectatorFrameUsed')
    const dropped = fieldsOf(lines, 'spectatorFrameDropped')
    assert.equal(leg.metrics.spectatorFramesUsed, POSE_FRAME_NAMES.length)
    assert.deepEqual(used.map(fields => fields.name), [...POSE_FRAME_NAMES],
      'the record names each frame the leg used')
    assert.equal(leg.metrics.spectatorFramesDropped, dropped.length,
      'the drop count is the frames the record says were dropped: ' + JSON.stringify(dropped))
    // The rule, not a gap: no frame the list names is a frame the leg dropped. Frames outside
    // the list are dropped whatever else this client sends.
    assert.deepEqual(dropped.filter(fields => POSE_FRAME_NAMES.includes(fields.name)), [],
      'a frame the leg used is not a frame it dropped')
    // The body is never told: no frame of this client reached the core's pipeline.
    assert.deepEqual(serverbound, [])
    assert.deepEqual(clientErrors, [])
  })
})

test('#1022 a frame that names no position or rotation is still dropped, and reaches no pipeline', async () => {
  await withSpectator({}, async ({ leg, bot, lines, poses, serverbound, clientErrors }) => {
    // The public alias a client has once it is in play.
    bot.chat(CHAT)
    await settleUntil(() => leg.metrics.spectatorFramesDropped === 1, "the frame the front refused")
    // A moment for a second frame to arrive, so the assertion is that one frame moved and not
    // that the count was read early.
    await new Promise(resolve => setTimeout(resolve, 100))

    assert.equal(poses.length, 0, 'a frame outside the list is not a pose')
    assert.equal(leg.metrics.spectatorFramesUsed, 0)
    const dropped = fieldsOf(lines, 'spectatorFrameDropped')
    assert.equal(leg.metrics.spectatorFramesDropped, dropped.length)
    assert.equal(dropped.filter(fields => fields.name === 'chat_message').length, 1)
    assert.deepEqual(dropped.filter(fields => POSE_FRAME_NAMES.includes(fields.name)), [],
      'this case sent no pose frame')
    assert.deepEqual(fieldsOf(lines, 'spectatorFrameUsed'), [])
    assert.deepEqual(serverbound, [], 'the body is never told')
    assert.deepEqual(clientErrors, [])
  })
})

test('#1022 a pose frame on a lane with no pose reader is dropped, and the record says why', async () => {
  await withSpectator({ poseReader: false }, async ({ leg, bot, lines, poses, serverbound, clientErrors }) => {
    bot.write('position', POSE_FRAME.position)
    await settleUntil(() => leg.metrics.spectatorFramesDropped === 1, 'the pose frame nothing read')
    await new Promise(resolve => setTimeout(resolve, 100))

    assert.equal(poses.length, 0, 'no reader was installed, so nothing was handed on')
    assert.equal(leg.metrics.spectatorFramesUsed, 0, 'a frame nobody used is not counted as used')
    const dropped = fieldsOf(lines, 'spectatorFrameDropped')
    const poseFrame = dropped.find(fields => fields.name === 'position')
    assert.ok(poseFrame !== undefined, 'the pose frame is in the dropped records: ' + JSON.stringify(dropped))
    assert.equal(poseFrame.reason, 'no_pose_reader', 'the line names the cause a reader acts on')
    assert.equal(leg.metrics.spectatorFramesDropped, dropped.length)
    assert.deepEqual(serverbound, [])
    assert.deepEqual(clientErrors, [])
  })
})
