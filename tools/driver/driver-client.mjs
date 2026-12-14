#!/usr/bin/env node
// Tiny client for the client driver. Run from the workspace with an SSH tunnel:
//   ssh -N -L 25599:127.0.0.1:25599 bafbi@nath.tail41e568.ts.net
//   node tools/driver/driver-client.mjs status
import net from 'node:net'

const args = process.argv.slice(2)
const op = args.shift() || 'status'
const host = process.env.GATEB_DRIVER_HOST || '127.0.0.1'
const port = Number(process.env.GATEB_DRIVER_PORT || 25599)

const request = { op }
if (op === 'click') request.label = args.join(' ')
if (op === 'clickAt') {
  // A missing coordinate is refused here: Number(undefined) is NaN, which JSON writes as
  // null, and the mod reads that as a point it was given.
  if (args.length < 2 || args.slice(0, 2).some(arg => !Number.isFinite(Number(arg)))) {
    console.error('usage: driver-client.mjs clickAt <x> <y>   (the point a screen read reported)')
    process.exit(2)
  }
  request.x = Number(args[0])
  request.y = Number(args[1])
}
if (op === 'interact') {
  // No argument is the entity under the crosshair. A named id is the whole number `entities`
  // reports, and a word is refused here: Number('sheep') is NaN, which JSON writes as null, and
  // the mod reads a null id as the crosshair — so a typo would press whatever the client happens
  // to be aiming at.
  if (args.length >= 1) {
    const id = Number(args[0])
    // Whole digits, and a number Gson can read as an int: a value past 2^53 arrives as a
    // rounded double, and the mod would press an entity the caller never named.
    if (!/^\d+$/.test(args[0]) || !Number.isSafeInteger(id)) {
      console.error('usage: driver-client.mjs interact [id]   (the id entities reports, or no id for the crosshair)')
      process.exit(2)
    }
    request.id = id
  }
}
if (op === 'watch') {
  // An absent action is the state the recorder holds, the one of the three that changes nothing.
  request.action = args[0] ?? 'status'
  if (!['start', 'stop', 'status'].includes(request.action)) {
    console.error('usage: driver-client.mjs watch [start <ms>|stop|status]   (the passive observation recorder)')
    process.exit(2)
  }
  // Number('one') is NaN, which JSON writes as null, and the mod reads a null ms as its default
  // interval, so a typo would arm a session at an interval the caller never asked for.
  if (args.length >= 2) {
    if (!Number.isFinite(Number(args[1]))) {
      console.error('usage: driver-client.mjs watch start <ms>   (the interval between samples)')
      process.exit(2)
    }
    request.ms = Number(args[1])
  }
}
if (op === 'perspective') request.mode = args[0] ?? 'third_back'
if (op === 'move') request.ms = Number(args[0] || 1000)
if (op === 'look') {
  request.yaw = Number(args[0] || 0)
  request.pitch = Number(args[1] || 0)
}
if ((op === 'break' || op === 'place') && args.length >= 3) {
  request.x = Number(args[0])
  request.y = Number(args[1])
  request.z = Number(args[2])
}
if ((op === 'break' || op === 'place') && args.length >= 4) request.ms = Number(args[3])
// The mod owns the default radius and refuses one it cannot use, so a caller names a
// number only to change it.
if (op === 'entities' && args.length >= 1) request.radius = Number(args[0])
if (process.env.GATEB_DRIVER_TOKEN) request.token = process.env.GATEB_DRIVER_TOKEN

const socket = net.createConnection({ host, port }, () => {
  socket.write(JSON.stringify(request) + '\n')
})

let buffer = ''
socket.setEncoding('utf8')
socket.on('data', chunk => {
  buffer += chunk
  const newline = buffer.indexOf('\n')
  if (newline === -1) return
  const line = buffer.slice(0, newline)
  buffer = buffer.slice(newline + 1)
  try {
    console.log(JSON.stringify(JSON.parse(line), null, 2))
  } catch {
    console.log(line)
  }
  socket.end()
})
socket.on('error', err => {
  console.error(`driver error: ${err.message}`)
  process.exitCode = 1
})
socket.setTimeout(15000, () => {
  console.error('driver timeout')
  socket.destroy()
  process.exitCode = 1
})
