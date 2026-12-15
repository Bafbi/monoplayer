// Clean fixture for #1242: unrelated calls and local names are not the listed operations.
export function unrelated (form, lock, session, client, buffer) {
  form.reset()
  lock.release()
  session.fail()
  client.writeRaw(buffer)
}

// A local name collision is not a binding to the owner's operation.
export function begin () {
  return null
}

const writeRawTo = () => null
export const localNames = () => writeRawTo()
