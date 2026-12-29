// Clean fixture for #1242: destructuring a method name from an unrelated object is not a finding.
export function resetFrom (form) {
  const { reset } = form
  reset()
}

export function claimFrom (other, holder) {
  const { claim } = other
  return claim(holder)
}
