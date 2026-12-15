// Negative fixture for #1242: an unresolved destructuring projection still fails closed.
export function take (board, holder) {
  let claim
  ({ claim } = board)
  return claim(holder)
}

export function send (front, client, buffer) {
  let send
  ({ emitCheckedRaw: send } = front)
  return send({ client, buffer, meta: { state: 'play', name: 'keep_alive' } })
}
