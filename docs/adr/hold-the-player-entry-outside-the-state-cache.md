# Hold the player entry outside the state cache

A vanilla client refuses a `spawn_entity` whose entity is a player until it holds
that player's `player_info` entry. It logs "Server attempted to add player prior
to sending player info", then "Skipping Entity with id entity.minecraft.player",
and the body never reaches the world. The live lane showed ten of them on one
landing: a spectator stood in a world with no players in it.

The spawn replays from the cache's entity domain. The entry cannot. #1027 took
`player_info` out of the cache and out of the replay because a recency bound
replayed an UPDATE whose ADD it had dropped, and a client that reads one ignores
it and then skips the body: a connection-ending defect traded for a tab list line.
So the ADD is held one frame per player uuid in
`src/core/pending-player-info.js`, and the replay sends it in front of the body
it is the condition of.

## Considered options

- **Cache the family, keyed by uuid.** Rejected. A bounded window cannot promise
  ADD before UPDATE for a family that carries seven UPDATE_* actions, which is
  #1027's measurement, and one frame lists many players, so a domain keyed by
  uuid would have to split a frame. This tree relays bytes rather than rebuilding
  frames.
- **Withhold the player spawns.** Rejected. It is honest and cheap — the client
  would skip them rather than be told to — and it leaves the world empty, which
  is the defect. The rule to spot such a frame is the entity type, and that is
  protocol data which moves between 26.1 and 26.2; `synthAttach` receives no
  version, and `virtual-players.js` takes the type as an input for that reason.
- **Write one entry per player from the proxy.** Rejected. The proxy holds no
  skin of its own, and an entry without a textures property is one more frame
  this tree authored for a body the backend already described. Replaying the
  backend's own add keeps the name, the skin and the tab list flag it stated.
- **Hold the entry in the leg, beside the socket.** Rejected. The front leg
  writes buffers and holds no tab list; per-uuid state there would put the
  product's replay order inside a byte pipe.
- **Replay the whole family, updates included.** Rejected. An update is a nicety
  next to the body that follows it, and a replayed update with no add behind it
  is the crash #1027 removed. The holder keeps the ADD and nothing else, and the
  replay sends no update at all.

## Consequences

- `join-synth` reads the adds from a `players` section that is not one of the
  cache's domains, and exempts that section from `LEG_OWNED` — the one place the
  policy's "not replayable" decision is overridden, and only for the frames the
  holder put there. A `player_info` frame a cached domain carries is still
  dropped (#1027), and a test pins both halves.
- The section is placed by uuid, never by the entity type: a holder only ever
  holds player uuids, so a spawn naming one is a player's spawn.
- The selection is per frame and the frame replays whole, so a batched add
  announces every player it names, bodies or not. That is a vanilla tab list:
  the server's player list beside the bodies in tracking range. A frame that
  names no player with a body in this replay is not sent, because it announces
  nobody the client can see.
- The holder is bounded and survives a reconfiguration, because that round builds
  a new `ClientPacketListener` and empties the client's entry map: the entries are
  owed again and this is the only copy that survived the cache's reset. It empties
  on a backend teardown, where the next session lists its own players at its join.
- `replay-summary` counts the section, so `players.info` is the tab list an
  attach sends and `players.bodies` is the bodies that tab list names. The rest —
  a player body whose entry the holder had evicted — needs the entity type to
  count, which that module does not read.
