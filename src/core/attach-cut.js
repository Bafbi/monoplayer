// #994: the cut a lane compares belongs to the first attach, and never to a later one.
//
// The core publishes every replay it writes as an `attach` event (#683): the snapshot the
// replay was built from, the pose it was built with, and the frames it wrote. N13 compares
// those frames on the online rung, and O27 and O28 compare them on the offline rung, and
// both lanes reattach later, so a second publish is a different replay and not the one the
// client decoded. The first wins, and a later attach never replaces it.
//
// Two lanes read one rule, so it lives here, where neither rung owns it. #934 wrote it in
// src/ladder/online.js, and #954 had the offline rung import it from there: importing a rung
// runs that rung's module scope, and the online rung loads the custody modules, so a change
// to one of them could break the offline rung and the gate with it. #994 is the move out.
//
// What stays at a rung is its own reading: which assertions compare the cut's frames, what
// it does when no attach has landed, and when it subscribes. That last one is a lane's fact
// and not this rule's, because a listener that arrives after an attach has missed it.
//
// Pure: it takes the core's emitter and keeps one event. No socket, no timer, and no frame
// passes through here, so nothing it holds can change what a client is sent.
export function recordAttachCut (core) {
  let cut = null
  core.on('attach', event => {
    if (cut === null) cut = event
  })
  return () => cut
}
