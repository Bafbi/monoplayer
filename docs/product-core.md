# Product core — pure, fake-integrated

Status: **live-verified** for attach, render, move, break, place, and
detach/reattach against Paper G0 (see the live-attach entry in
[testdata/runs.md](../testdata/runs.md)).
The socket-free unit suite is `mise run test`, and `mise run check` adds the offline
loopback; each reports its own count, so this page repeats none of them. The protocol
spike (`src/spike/proxy.js`) is frozen and untouched.

**The model is one account and many bodies**
([one account, many bodies](adr/one-account-many-bodies.md)). An account's session on
one server is a *body*. The client that claims a body is its *driver* and drives it.
A client watching that body without control is a *spectator*, and nothing it sends
reaches a server. On a lane that serves the picker, a client with no body lands in
it, and the dialog offers the allowed servers. Two sections below carry the shipped
form: [One driver, and the lanes that can refuse a second
client](#one-driver-and-the-lanes-that-can-refuse-a-second-client-269-312) for who may
drive a body, and [The configuration baseline and the
picker](#the-configuration-baseline-and-the-picker-257) for the picker and the claim.
Delivery belongs to a channel (#269, #259). The transparency the proxy claims is the
driver's, on the body they claim ([transparency.md](transparency.md)).

Live note: the first live attach failed with `add_entity ... 114 bytes
extra` because backend login-phase frames (`encryption_begin`, `compress`,
`success`) entered the play join prefix. The core now ignores every frame
state except `configuration` and `play` (`metrics.nonPlayFramesIgnored`).
Bundle delimiters are dropped while their enclosed frames are relayed
individually, so chunks and entities replay without the bundle wrapper.

Live note (2026-11-08, Skyblock): the backend sent a clientbound `transfer`
to `sky-2.excalia.fr:25565`. The proxy relayed it, so the attaching client
reconnected to that address as Bafbi, outside the puppet. The frame had also
entered the generic cache, so it was replayed onto the next attach and killed
that client in 1.65 s. Clientbound connection control is now blocked and
uncacheable at one decision point; see "Clientbound policy" below.

B1 is the product-shaped core with **no real tokens, no sockets, no Microsoft
auth**: adapters and the clock are injected, and the core opens no socket.
`--start` runs the Service, and the image's `CMD` is `--start` (`Dockerfile`).
Any other invocation starts the front leg and the backend leg. A default
invocation is refused: with no `MONOPLAYER_BACKEND_HOST` and no `--config`,
`--start` exits 2 with `refusing the default config`.

## Module map (`src/core/`, `src/legs/`, `src/observability/`, `src/service/`)

| Module | Role | Purity |
|---|---|---|
| `src/core/state-cache.js` | Bounded state cache: join prefix + configuration replay prefix + per-domain warm state | pure |
| `src/core/body-caches.js` | The cache each body owns: one state cache per body, created on its first dial and shared by that body's readers | pure |
| `src/core/body-availability.js` | Whether a claim may dial a body: the body the session holds now, or the one a dial is in flight for, and the word a refusal carries (#1015) | pure |
| `src/core/join-synth.js` | Ordered attach stream from a snapshot: config replay, join prefix, ONE synthesized position per attach, warm domains, and the held player entries in front of the bodies they announce | pure |
| `src/core/preauth-window.js` | The count of sockets inside the pre-auth window, and the total cap on it (#201) | pure |
| `src/core/identity.js` | Front-leg identity gate: the Login Start whitelist review, denying **before Login Success** by construction. The attach check's session step is the front leg's, so this module keeps no second pass (#721) | pure |
| `src/core/relay.js` | Serverbound drop rules (per-leg mechanics + the chat frames whose text is spoken as the puppet), pose capture (backend teleport authoritative over client movement) | pure |
| `src/core/clientbound-policy.js` | One decision table for every clientbound frame: whether it caches, relays live, replays, or never crosses. Drives the router, cache, join-synth, and the front's replay filter | pure |
| `src/core/session.js` | `boot → warm → attached ⇄ detached`, `transferring` for a client that follows a move, `reconnecting` with **exactly one** scheduled reconnect, `down` for a body nobody claims or one a player ended, `failed` fallback; `backendLogins` counts only real backend logins | pure, injected clock |
| `src/core/transfer.js` | The move coordinator: one record owns the move in flight for a seamless transfer or a reconfiguration. Every view derives from it, including the one `move` answer a lane snapshot carries. Pure, on top of the session's `transferring` state and the cache's `restore`. | pure |
| `src/observability/redact.js` | Log redaction with fixed sentinel `[REDACTED]`; every core log line passes through it | pure |
| `src/observability/secrets.js` | Secret scanner for reports: findings with index and kind, spans rewritten to `[REDACTED]<kind>`. Custody and the driver lane both import it here | pure |
| `src/legs/fake-legs.js` | Test fakes for both legs (no sockets) | test-only |
| `src/service/monoplayer.js` | Composition root: config (`loadConfig`, `DEFAULT_CONFIG`), metrics, logs; CLI skeleton | adapters injected |
| `src/service/wire-leg-to-core.js` | The core-to-leg wiring: `FRONT_LEG_CALL_INS` and `BACKEND_LEG_CALL_INS`, one table per interface, and `wireLegToCore`, the function that applies one table to a leg (#592, #605, #607) | pure |
| `src/service/control.js` | The runtime control document (`createControlDocument`): one file per key, each re-read where it is used, and the allowed-server list the picker offers, live file first (#229, #262, #356) | file reads, no sockets |
| `src/service/readiness.js` | Readiness helpers the live CLI and the ladder runner share: the cache stats line, the warm wait, and the fallback that settles a cold lane | timers, no sockets |
| `src/service/start-live.js` | `--start`: the environment overlay over the config document, the live legs, readiness, the journal, the reconnect handler, and the panel's readers | real I/O |
| `src/service/cli.js` | CLI plumbing every entry point shares: `flag`, `detail`, `candidateLines`, `withTimeout`, `waitFor` | pure; at most one pending timer per call, no sockets |

### Cache domains and bounds (`state-cache`)

The cap on each domain is a default in `createStateCache` (`src/core/state-cache.js`), and
this page repeats none of them:

- `prefix` (join, verbatim through `chunk_batch_finished`) — names capped; overflow
  evicts oldest and is **counted** (`metrics.overflows`), never silent.
- `config` (configuration-phase replay prefix). Per-leg config
  keep-alives/pings are dropped at capture.
- Warm domains: `chunk` (latest per `cx,cz`, `unload_chunk` deletes the key),
  `block` (FIFO ring), `entity` (keyed by entity and by entity slot — one per
  metadata index, one per effect id, one `destroy`, one per other entity frame;
  every entity frame the policy accepts, except the relative-move frames),
  `inventory` (newest per windowId), `latest` (the volatile values a client
  keeps one of — the names are declared in `LATEST_ONE_PER_PLAYER` and
  `LATEST_SELECTORS`, and which of `game_state_change`'s reasons are state at
  all in `GAME_STATE_REASONS`, each with the reason it is there), `generic`
  (anything else state-bearing, FIFO).
- The entity domain holds the raw frame per slot, so an attach replays bytes: it
  locates a metadata index, it never rebuilds a frame. One `entity_metadata`
  frame writes one slot per index it carries and is still one entry in
  `snapshot().entities`. Three bounds: `maxEntitySlots` (a record past its
  depth drops the whole entity, counted in `metrics.overflows.entityDepth` — a
  truncated record would replay a dropped index at the client's default),
  `maxEntities` (least recently updated entity evicted,
  `metrics.overflows.entity`), and `maxEntityFrames` (the slots the whole
  domain holds, `metrics.overflows.entityFrames`, so the worst case is a number
  rather than `maxEntities` times `maxEntitySlots`).
- Two entity states live outside a record. A removal for an id the domain never
  held — every body the join prefix spawned is one — waits in a bounded list
  (`stats().entityRemovals`), because a record per such id would let a busy
  world's removals evict the bodies that are still alive. And an id a bound
  dropped is remembered (`snapshot().entityDropped`,
  `stats().entitiesDropped`): later frames for it are suppressed and counted in
  `metrics.entitySuppressed` until a spawn, `spawn_entity` or `add_entity`,
  starts the body again. Replaying those frames is the "present in the tab list,
  absent from the world" shape #218 measures.
- A play `login` and a `respawn` flush the entity domain (`metrics.entityFlushes`).
  26.x has no separate dimension-change frame: `respawn` carries the new
  dimension. The flush is the cache's own hook, because a respawn is ordinary
  play state and no other module sees it.
- `latest` keeps one value per player, or one per selector where one name
  carries several unrelated frames (#1213). `game_state_change` is the second
  kind: one name, many reasons, and only `change_game_mode` states a game
  mode. Keying by name alone let a chunk wait or a rain level evict the mode the
  backend stated, so a claiming client landed in its default until a region change
  made the backend say the mode again.
- A slot is written rather than appended to, so the newest statement of one reason
  replaces the one before it. The entries leave the cache in capture order, which
  is the order the domain replayed in before it had a second key. A frame whose
  selector field is missing keeps one shared slot for a name whose selector values
  are all state, the way an entity frame naming no metadata index does. It keeps
  none for `game_state_change`, whose selector is a reason: a frame this cache cannot
  name is not a value it keeps (the fail-closed bullet below says why). The slot
  bound is per name, so a stream of reasons cannot evict the health or the abilities
  a replay needs. That bound is a backstop, not a size an operator tunes. A backend
  sends the reasons the protocol table names, which are well under the cap, and a
  reason the table does not name never reaches the map at all; what the cap catches
  is a mapper that grows past it.
- `game_state_change` is one name whose reasons split in two (#1218). A reason
  that states a value the client keeps is state. A reason that is an event the
  client plays is not: a slot would hold it, and a later attach would be handed
  an event that already happened, which is a won game's title, the puffer-fish
  sting, or the demo prompt. `GAME_STATE_REASONS` (`src/core/state-cache.js`)
  declares every reason the mapper names as `kept` or `played`,
  with the vanilla call that decides it, and a played reason keeps no slot here.
  The answer is "keep no slot" rather than "store it and never replay it",
  because a slot is the whole shape of the domain: memory spent on a frame no
  replay may carry. The reason may arrive as the mapper's byte or as the name a
  leg decodes, and both spellings are one row.
- The default is fail closed. A reason the table does not name keeps no slot, and
  neither does a frame the leg handed no `reason` at all: a frame this cache
  cannot name is a frame it does not understand, and a replay states only what it
  understands. So a protocol bump cannot start replaying a reason nobody has
  read. The audit in `test/core/state-cache.test.js` fails until that reason has a
  row, and the cache refuses it meanwhile.
- This binds the warm domains and not the join prefix. The prefix replays
  verbatim, so a played reason that arrives before the cache is warm still
  reaches a later attach, which #1229 tracks.
- The operation-selector audit (`KEYED_OPERATION_FRAMES`) cannot see that shape,
  and `reason` is not the only way to miss it: that table answers whether a frame
  may cross at all, and every disposition it declares keeps a name out of
  `latest` or pins it to the generic ring. So a name that belongs in this domain
  is declared here instead. `test/core/state-cache.test.js` holds each declared
  selector to the protocol table as a mapper, a value space rather than the float
  beside it, and holds every other name in the domain to a case that proves one
  slot holds the newest frame.
- `snapshot()` carries the warm flag and the capture sequence, and `restore(snapshot)`
  puts a snapshot back entry-for-entry (#22). A restore that lost the warm flag
  would file every new frame into the join prefix, and one that renumbered the
  entries would reorder the entity/generic merge join-synth builds. The entity
  section of a snapshot is flat and in capture order even though the domain is a
  keyed map, and the `latest` section is flat for the same reason now that one of
  its names is keyed twice: `restore` rebuilds both maps from those arrays through
  the same keying the capture path uses.
- Not cacheable: whatever `clientbound-policy.js` answers `cache: false` for —
  per-leg mechanics, live-only chat and per-request answers, every blocked
  connection-control frame, and the id-keyed families below. That table is the
  list; a copy here drifts. Chat is relayed live, never replayed; the chat mode
  decides which chat frame crosses.
- A frame keyed by an id that carries an operation on a record the client keeps
  is a family a reply from a recency ring cannot carry: its operation can outlive
  the add it mutates, and the client then reads a record it does not have. Each
  such frame is declared in `KEYED_OPERATION_FRAMES` (`src/core/state-cache.js`)
  with the disposition that keeps the property and the reason for it, and the
  audit in `test/core/state-cache.test.js` holds the declaration to the policy
  (#1027, #1028).

### One cache per body (`body-caches`)

The cache belongs to a body, not to the process. `src/core/body-caches.js`
creates one state cache per body. Every read of that body answers with the same
instance, so a body's driver and its spectators share one replay. Two bodies
share nothing: no frame, no bound, and no capture counter. That counter orders
the entity and generic merge, so two bodies must not interleave into it.

There is no body cap. A lane offers one body per allowed server, so the allowed
server list is the bound. Caps wait for the per-body numbers, and they are
configuration when they land (`docs/adr/one-account-many-bodies.md`).

A body's fault resets that body's cache and no other. The composition root's
teardown resets the cache of the body whose session ended. A sibling body's
snapshot, warm flag and sequence numbers are untouched.

A dial names the body it serves. A move dials another server, so it dials that
server's body. A failed move puts the snapshot back in the body the move started
on, and releases the target body's cache with the target's session.

What still serves one body at a time is the session, not the cache: a session
holds one backend connection, and one lane serves one body until a body gets a leg
of its own (#1048). So a claim on a second server is refused with
`one_body` while the lane is serving one, and the sentence names the server that holds
it, because that is the row whose Disconnect frees the lane (#1015). What it frees is
the body the session holds: an ended body is free at once, and a transfer that took the
body elsewhere releases the claim nobody is left in.

### Attach stream order (`join-synth.synthAttach`)

1. configuration replay prefix (ordered; leg-owned frames stripped — again, defensively)
2. join prefix in capture order (`login`, `game_state_change`, chunks; the backend
   `position` is never replayed), each frame's bytes unchanged
3. **one** synthesized position at the current pose, injected just before the
   first chunk-bearing frame (`chunk_batch_start`/`map_chunk`), else at the
   tail — with a fresh, proxy-owned teleportId (IDs are consumed only when a
   position is actually sent); and in that same slot one `update_view_position`
   beside the **newest** `update_view_distance` the cache holds, the centre
   restated to the chunk the pose is in (#1040) and, with it, the radius restated
   to the square the cache's chunk bound was sized for (#1132)
4. warm domains in snapshot order (chunks → blocks → entities → inventories →
   latest → generic), except that a generic frame carrying a body's state
   replays with `entities` in capture order (`ENTITY_GENERIC_FRAMES`). The
   entity domain is keyed by entity, so its section is rebuilt in capture order
   before it leaves the cache
5. the held `player_info` adds, immediately in front of the first body they are
   the condition of (#1030). A client skips a player's `spawn_entity` until it
   holds that player's entry, and the cache carries no `player_info` (#1027), so
   the add comes from `src/core/pending-player-info.js` and travels on the
   snapshot's `players` section. A frame that names no player the replay has a
   body for is not sent, and no update is ever replayed

A `chunk_batch_start` that no later `chunk_batch_finished` closes is withheld,
wherever its section put it (#1096). The rule and its reason are in
`src/core/join-synth.js`.

The merge is the one exception to the fixed order. The cache routes an entity's
absolute position frames to `entity` and its relative-move deltas to `generic`,
and a delta only means something after the frame that preceded it. It routes a
body's attributes, equipment, and passengers to `generic` as well, and those are
state the body's own frames must neither outlive nor be outlived by. So those
frames replay as one stream ordered by the capture sequence every entry carries
(`join-synth.replayFrames`). An effect is the other way round: its add and its
removal share one slot in the entity domain, because that slot outlives the
bounded generic ring, and splitting the pair would let the bound replay an effect
the backend removed (#222). The rest of `generic` keeps its place, so a
`close_window` still replays after the `window_items` it closes.
`state-parity.snapshotFrames` calls the same function, so the expectation cannot
drift from the replay.

The view square moved to item 3 for a reason the client decides: it keeps one
square of chunks, the centre and radius it was last told, and it answers a chunk
outside that square with "Ignoring chunk since it's not in the view range" and
stores nothing. Both frames used to replay from `generic`, the last section, so a
client read every chunk before it learned the square those chunks belonged in. The
centre is a value the client keeps, so it holds a `latest` slot (#1238): the ring
could evict it, and a replay then stated no centre at all. The radius is ordinary
cached state and still replays from `generic` (#1236). One declaration of each
replays now, the newest, in front of the first chunk;
`state-parity.snapshotFrames` calls the same reader, so the expectation moves with
it.

Two numbers meet there, and #1040 and #1132 settled which one wins for each. The
square the replay was built around is the cache's chunk bound; the square the client
keeps is the centre and radius this replay states. Both are statements a backend
made, so each is reconciled with the thing that measures the chunks this replay
carries: the pose for the centre, and for the radius the wider of the cache's bound
and the statement.

The centre is the **pose's** chunk, because the terrain the client needs arrives
from the live backend around the body's pose, while a cached centre can describe a
world the body has left. The radius is the **larger of two numbers**, each a
statement this session's own backend made: the cached `update_view_distance`, and
the square the cache's chunk bound was sized for by a play login. The larger one
wins, so each direction has its answer. A radius smaller than the terrain would make
a client discard rows the cache still holds and the replay still hands over, which is
a hole no later frame fills. A radius larger than the chunks would promise terrain no
frame of the replay fills. Neither number is the configured bound: that one is
memory, and reading it as a square would lower every statement a server makes below
it. `join-synth.restateViewCentre` and `join-synth.restateViewRadius` hold the two
rules and their reasons.

A session outlives the backend that stated its square (#1015), and a claim lands a
client on the session the lane already has, so the square a client holds can be one
a backend it left made. That is the fact both rules reconcile with. A reset clears
the cache's bound with the chunks it measured, so after a move the square is the
serving backend's own again, and a replay then states it.

Replayed keep-alives, positions, chat frames, pings, and blocked
connection-control frames are structurally impossible; the synth double-checks
and counts rejections (`counts.skipped`).

### Clientbound policy (containment)

The front client is a separate connection authenticated as Bafbi. A frame that
tells the puppet's connection to reconnect elsewhere must not be relayed: the
client would follow it as Bafbi, outside the puppet and its custody. The
2026-11-08 incident did exactly that, and the frame was cached too, so it also
replayed onto the next attach.

`src/core/clientbound-policy.js` is the one decision table for every
clientbound frame in play and configuration. The rows below say what a decision
means and name the sets that hold it. Which frames a set holds is that module's
answer, and no cell here repeats it.

| Decision | Cache | Relay live | Replay | Use |
|---|---|---|---|---|
| `state` | yes | yes | yes | ordinary game state, `PLAY_ORDINARY` and `CONFIG_ORDINARY` |
| `cache_only` | yes | no | yes | kept for an attach replay, never relayed live, `PLAY_CACHE_ONLY` |
| `live_only` | no | yes | no | relayed while a client is attached, never replayed, `PLAY_LIVE_ONLY` |
| `per_leg` | no | no | no | owned by each connection, `PLAY_PER_LEG` and `CONFIG_PER_LEG` |
| `block` | no | no | no | never crosses, cached or replayed: `PLAY_BLOCK`, plus `CONFIG_BLOCK` in configuration |
| `control` | no | yes | no | answered by the human, `CONTROL_FRAMES` with `RESOURCE_PACK_FRAMES` |

Unknown names and unknown states fail closed (`block`, `unknown: true`) and
log once.

`control` is the sixth decision (#16, #98): control dialogs, and the resource
pack the client answers. A control frame relays to the player who answers it,
and never caches or replays, because a pending holder keeps the one copy.

The router, `state-cache` (`classifyPlay`/`classifyConfig`), `join-synth`
(`LEG_OWNED`), and the front leg's configuration replay read the same policy.
The front leg's `writeRaw` keeps a counted last-write gate, so a router
regression cannot leak a blocked frame. The gate is `mayCrossToFront`
(`src/core/clientbound-policy.js`), which reads the policy's `decision` and
refuses a `block` frame outright. It refuses a second subject as well: a
`cache_only` frame written while a client is in play, which the table above says
is never relayed live. The one `cache_only` write it admits is the replay, and
that write is marked where the frame is built. `writeSynthFrame`
(`src/service/monoplayer.js`) puts `replay: true` in the meta, and the leg hands
it to the gate as `fromReplay`, so a `cache_only` frame without that marker is
refused (#1138). A coverage test walks the vendored 26.2 protocol and fails when
a name is not classified.

A **refused** transfer while a client is in play (follow disabled, invalid
target, a loop, or the chain limit) sends one proxy notice per attach. The
notice is proxy speech, not server speech, and never includes the target
address. It rides a synthetic advancement with a visible toast
(`src/core/notice.js`): the add completes one named criterion and asks for the
toast, and the removal that follows leaves the client's advancement map as the
server left it. The frames set `showAdvancements: true`, the flag the 26.x
client reads to decide whether to raise a toast, so a backend that just muted
its own toasts cannot silence the proxy's notice. A toast frame the front leg
cannot write falls back to a local `system_chat` line. A removal that fails
twice leaves that one advancement on the client until its state is rebuilt: it
is counted in `noticeGhosts` and logged as `proxyNoticeGhost`, and the id is
never reused.

`notice(text)` on the core is the entry point. It runs with no client
attached: the front leg would drop the writes, so the call logs
`proxyNoticeUndelivered` and returns `sent: false` rather than claiming a
delivery nobody saw. A refusal that arrives while the client is still finishing
its configuration is dropped and logged as `transferNoticeSkipped`, because a
play frame cannot reach that client.

The failed-target notice (#22) waits for the client instead: when the client
followed a move into configuration, the notice goes out after the restored
snapshot puts it back in play, so the toast lands on a client that can read it.

`start_configuration` from the backend never crosses: relaying it would hand the
client a connection-control frame it must not act on by itself. The kept
connection, which is the default, serves the phase on the client's own
connection (#22): the front leg writes its own `start_configuration`,
relays the restarted configuration frames, relays the `finish_configuration`,
and the client's answer returns it to play. The same path serves a followed
transfer's target. With `transfer.keepConnection` off, the core ends the puppet
leg instead, and the normal backend-down path kicks the client with
`The server reconfigured this session. Reconnect in a few seconds.`.

### Pre-auth window (#201)

The front leg counts the sockets inside its pre-auth window: from accepting a
connection to the moment the client's UUID is resolved and the attach whitelist
has accepted it. Past that point the connection is a session, and the count never
looks at it again. The window is bounded by `preAuth.maxConnections` (16 by
default), and the leg closes a connection over it before any of its own state
exists for that connection: no login review, no configuration interceptor, no
channel.

The limit is a connection total rather than a rate or a per-source figure. A
TCP tunnel may present its own address instead of the client's, and a count does
not care whose address a socket carries (#199). The per-source limits and the
measurement that decides whether they mean anything arrive with #204.

A refused socket is destroyed rather than ended. The library's `end` waits on a
30 s close timeout, and a flood would sit in that wait. The client therefore sees
a closed connection, not a reason.

A connection denied before the whitelist accepts it stays counted until its
socket ends, which the library's close timeout bounds at 30 s. A denial flood can
therefore hold the window closed for that long. The deadline is disarmed at the
denial: the denial is that connection's decision, the close timeout bounds its
socket, and a deadline left armed would report a refused stranger as a stuck
socket. A denial after the accept, such as a backend that is not ready, lands on
a connection that has already left the window.

The reason is the operator's: the `preAuthRefused` log line, once per saturated
window rather than once per attempt, `front.preAuthRefused` in the heartbeat,
and `monoplayer.preauth.refused` in the telemetry.

### The pre-auth deadline (#205)

The cap bounds how many connections sit in the window. Nothing bounded how long
one stayed. `minecraft-protocol` sets no idle timeout on its client,
`closeTimeout` starts only after `end()`, and keep-alive runs in the play state
only, so a socket that is accepted and never speaks held its slot until its peer
closed or the process restarted. A stranger who opened `preAuth.maxConnections`
silent sockets closed the window by doing nothing, and the cap then refused every
real join. The library's own login timeout does not cover this case: it arms when
the login state starts, which needs a handshake the silent socket never sends.

`preAuth.deadlineMs` (30 s by default) is the bound. A connection still in the
window when its timer fires is destroyed, counted, and logged. Destroyed rather
than ended, for the reason the cap destroys: ending waits on the library's 30 s
close timeout, which would hand a silent peer another deadline's worth of slot.
The timer is disarmed when the connection leaves the window, so a slow but real
login that reached the whitelist is never cut by a bound it already met.

The close has its own reason, `preauth_deadline`, so an operator can tell a full
window from a stuck one. It is counted in `front.preAuthExpired`, sampled into
`monoplayer.preauth.expired`, and logged once per expiry.

Every expiry is logged, which the cap's refusal is not. The cap suppresses
because a flood writes thousands of refusals a second. An expiry cannot: the
window admits at most `preAuth.maxConnections` connections at once, so one
deadline period produces at most that many lines. Suppressing them would cost an
operator the only signal a sustained attack gives, because an attacker who keeps
staggered silent sockets in the window never lets it empty.

A sustained flood is not ended by this. An attacker who reconnects every 30 s
still closes the window for the moments it is full. The deadline bounds one
socket's occupancy; the per-source limits that answer a flood arrive with #204.

### One driver, and the lanes that can refuse a second client (#269, #312)

A body carries one driver. Which mechanism refuses the second client depends on the
lane's shape, and the two shapes refuse at different points.

A lane that offers a picker refuses by claim. Every admitted join reads the picker,
and the claim is what refuses a second client on a driven body. The refusal is one
sentence naming the holder. The client stays connected, in the picker, free to
spectate or pick something else (#259).

A lane that offers no picker has no claim to refuse at, and #269 deleted the front
leg's attach slot, which is what used to refuse the second client at `beforeLogin`.
Refusing at the attach is one phase too late. The client's configuration has already
been replayed to it from the body's cache, and the `already_attached` answer only
arrives at `playerJoin`. That is a kick read after a phase the client should never
have been shown (#312).

So the core's login decision refuses it, before Login Success and before every
configuration frame. The decision carries reason `already_driven`, the field
`lane: no_picker`, and one sentence the front writes into the login-state
`disconnect`: `Monoplayer: another player is already driving this server. Try again
when they leave.` The login decision is the last place this lane shape can refuse,
and the only one it needs.

The session keeps `already_attached` for a client the login admitted earlier. A
connection can fail between its login and its `playerJoin`, and that leaves a login
decision that is no longer true. The session is still the authority at the attach.

What a loopback proves: O67 refuses a second client on a pickerless lane with no
configuration frame and no login success. O60b sends one to the picker on a lane that
offers it. What a loopback cannot prove: what a vanilla client draws for either
sentence.

### What a channel may be shown (#1014, #1040)

A spectator is a client of this leg, not of the body's server. It watches the
body's stream, its own frames reach no backend (#269), and the two facts together
decide which frames it may receive. The decision is one table,
`CHANNEL_FRAME_REASONS` in `src/legs/live-front.js`, read by `bodyFrameWithheld`:
a frame added to it is a row rather than a branch, and **that table is the list of
names**. Every frame it withholds is counted by reason and by name, so a run can
see what a client was not told. Three reasons, and each with one:

| Reason | What it covers | Why |
|---|---|---|
| `mode` | The body's game mode and abilities | They belong to whoever drives the body (#259). A spectator's client is told the spectator mode the core writes to its channel, and a write that names one channel is the lane deciding for that client, so this reason is withheld from the broadcast alone |
| `screen` | The body's container, sign, book and dialog frames, and the frame that closes a window | A screen is the body's inventory, or a question only a client with a serverbound path can answer. A spectator has neither, so the screen would sit open on a client that cannot act on it, and `close_window` would shut a screen the player opened for themselves. Withheld on both paths: a replay writes one channel at a time. The container module of #1017 comes later |
| `view_range` | Chunk and light frames, on **every** channel | A chunk outside the square this client was last told to keep holds no terrain for it: it stores nothing there and logs one line per frame, so the frame buys a warn line and nothing else. The square is the client's fact, not the role's (#1040): a driver's channel keeps one too, and a driver's attach used to receive the rows the cache keeps on purpose while the terrain it needed was discarded, which is the "Loading terrain" screen |

`mode` and `screen` are the role's (`WITHHELD_REASONS` in the same file, one
row per reason, with `roleOnly: true`): a driver needs its own mode and its own
screens. `view_range` is not: the leg judges it for every channel, by the square
that channel was told. A reason with no row in that table is a reason nothing
counts, and the lookup throws rather than falling through to a counter.

**The numbers the client keeps** are the centre and the radius this leg wrote to
it: the play login's own view distance, an `update_view_distance` after it, and
the centre from `update_view_position`. The centre is held in `latest`, because
it is one value the client keeps (#1238); the radius is ordinary cached state.
The centre is restated before the first chunk, and so is the radius where the cache
holds a statement to restate. A lane whose backend stated its square only in the
play login keeps that login's radius, and loses nothing by it: a cache is reset
before a new backend's login, so the login a replay carries belongs to the backend
serving this client, and the square it states is the one the live stream fills. Its
own `client_information` view distance is *not* one of them: the lane sends the
backend's cap and never the client's render distance (#18), and a spectator's
settings reach no server at all (the leg records them on the channel, counts them
as `spectatorSettings`, and writes them nowhere).

The leg reads those two numbers from the frames it writes, not from a second
opinion about the body, and `src/core/client-settings.js` holds the arithmetic
that decides a chunk (`chunkOfBlock`, `viewSquareHolds`). The replay and the leg
therefore answer "is this chunk inside the square" with one rule, which is what
keeps a correct withhold from looking like a hole.

Two edges, both deliberate. A channel whose square the leg has not seen, or whose
record is missing any one of its three parts, withholds no chunk:
`chunkOutsideSquare` answers false for such a square, because a frame nothing can
place is a frame this leg must not decide about, and withholding a chunk a client
would have kept is a hole no later frame fills. No part is invented from the pose,
the login, or the chunk bound: a square this process computed but no socket took is
not a fact about the client (#1127). And the boundary itself is the server's own
convention, a chunk at exactly the declared radius being inside it; the client's
line is the only thing that measures that edge, which is a two-client run (#634)
rather than a test here.

That silence covers a square that never reached the socket. A square the session had
and the cache lost is the other case, and the centre now holds a `latest` slot so
the ring cannot take it away (#1238). The attach-order paragraph above states what
the ring did and why the slot answers it.

The withhold is delivery-side, so the parity expectation built from
`replayFrames` still equals the replay the core offered: the leg drops a frame a
client would drop, and the snapshot says what the replay offered. What a rung cannot
say yet is that the leg dropped it — a cut that compares the client's frame names
against the replay sees the withhold as a missing frame (#1124).

**The teleport pin is diagnosed and not fixed** (#1014). After the body
teleports, the proxy re-asserts a proxy-owned `position` on every channel of the
body, and the spectator's client answers it with `teleport_confirm`, which the
leg drops like every spectator frame. That confirmation is *not* a request and
nothing waits on it: the core's `serverboundDroppedByName` counts the driver's
own confirmations for the same reason, and the backend already answered the
body's own. Whether a client left mid-teleport stops taking movement is a client
fact no offline rung can measure — the frame is right, the ordering is right, and
the symptom needs two real clients (`#634`, the dev lane). What this change
leaves is the evidence a run needs: the drop is now counted by frame name
(`spectatorDroppedByName`), so a run can say whether the confirmation was among
them before it changes anything about position delivery.

### The configuration baseline and the picker (#257)

A lane with no backend session has no configuration phase to replay, and a client
that joins it is refused. `MONOPLAYER_PICKER=1` changes that one case and nothing
else. A whitelisted client is held in the configuration phase and shown a dialog
listing the lane's allowed servers.

Two deployed lanes serve a picker since #579: the live lane, where a real player meets
it, and the dev lane, which runs the same front against a disposable Paper. The switch
is off by default, so a lane that names no `MONOPLAYER_PICKER` still refuses a
backendless join.

On a lane with a picker nothing is dialled before a claim, and a claim is what keeps a
body's retry armed. A driver that leaves releases the claim, and the body stands
unclaimed, which is a body a client may watch.
[The session invariants](#session-invariants-sessionjs) carry the rest.

- **The phase is a recording, never a construction.** `minecraft-protocol` writes
  registry frames only from `options.registryCodec`, and the codec it can write is
  the one vendored in minecraft-data: no registry tags, and for 26.2 one registry
  short of what a server sends (`minecraft:sulfur_cube_archetype`). A vanilla
  26.2 client that receives it finishes configuration and then fails on the first
  holder it cannot resolve. `src/legs/configuration-baseline/26.2.json` is the
  gate lane's Paper 26.2 build 135 configuration phase, recorded byte for byte by
  `src/ladder/capture-config.js`. Two captures of the same server are identical.
  `src/legs/configuration-baseline.js` validates it and hands the front leg the
  frames a picker join is served: the recording's own order, one kind of frame left
  out, which is the next bullet.
- **The phase stays open.** The recording carries a `finish_configuration` and the
  front does not send it: the picker dialog is the phase. A client that answered
  with `finish_configuration` would enter a world that does not exist.
- **The picker's phase carries no registry data (#598).** A client loads registries
  once, at the frame that ends the configuration phase, and a second copy of a
  registry id does not merge into the first: the client reports a duplicate key and
  drops the connection at `ClientboundFinishConfigurationPacket`. The recording's
  29 `registry_data` frames are therefore not served. The reader a picker join is
  served through withholds them (`baselineFramesFor`), so the front leg is never
  handed a frame it has to remember not to send. The rest of the recording goes out in
  recorded order: `custom_payload`, `feature_flags`, `select_known_packs` and
  `tags`. The dialog needs a phase the client parses; the registry set belongs to
  the body a claim lands the client in.
- **The pick rides in the action id.** `src/core/picker.js` builds a
  `minecraft:multi_action` dialog with one `minecraft:dynamic/custom` action per
  server, and reads the answer out of the frame's first field. The vanilla answer
  is `Identifier id, lengthPrefixed(optional anonymous NBT)`, while minecraft-data
  omits the length prefix: the library's writer and reader both disagree with the
  wire. The id survives in both, and `additions` does not, which is why the pick is
  never carried there.
- **The dialog is Minecraft's own shape.** The front authors a
  `minecraft:multi_action` dialog. It carries a string `title`, one column, and
  `can_close_with_escape` false. Each server is one action button, with its label
  and width written inline beside an action of type `minecraft:dynamic/custom`.
  An `exit_action` of that same shape ends the connection rather than closing the
  screen, so a player who decides not to claim can leave (#1013). Both dialogs carry
  it, from one builder, so a server's own dialog ends the connection too and a player
  who clicks into a server and then decides against every verb is not stuck a level
  down (#1046). Both labels name the act the click does — leaving — rather than a
  navigation it does not: "Back" to the list would leave the connection open and read
  the list again, which is a navigation with a record of its own, and no ticket has
  taken it.
  Paper 26.2 loads the same dialog as a datapack registry entry, and its
  `RegistryDataLoader` refuses a copy with no `title`. Loading this one unchanged
  is how the shape was checked without a client.
- **That phase carries a dialog inline.** The 26.2 client reads the configuration
  `show_dialog` with `CONTEXT_FREE_STREAM_CODEC`, so no `minecraft:dialog` entry is
  needed. Its `ClientConfigurationPacketListenerImpl$2` extends
  `CommonDialogAccess`, so a custom action is clickable there and only command
  actions are inert.
- **Nothing is attached.** A picker join holds no channel and never reaches the
  core's session, so several clients may read the picker at once. The core
  counts the join as `attach_picker`, not as a denial. A pick is recorded and the
  client is shown that server's own dialog. The answer to it is recorded too.
- **The claim is recorded at the pick, not at login (#267).** The client that
  clicks `Claim` claims the body the frame names, and `src/core/claims.js` records
  it. Two rules hold. A body carries one claim. A connection carries one claim. A
  second claim on a claimed body is refused with one sentence naming the player who
  holds it, so two people never share a body's controls. The holder is the
  connection, so the claim ends when that connection ends. A client that never
  clicks `Claim` therefore holds nothing. Delivery is a channel's (#269): a grant
  opens the driver's channel on that body, and a body's frames go to every channel
  on it. The attach slot is gone, so a second claim on a driven body is refused by
  the claim rather than by an earlier admission check. A spectator's delivery exists
  beside it (#269, #259): the body's play state, on that connection, with nothing
  dialled, landed by the picker's own Spectate verb.
- **A claim is a landing (#258).** The click that grants a claim is the one thing
  that dials a body. The front asks the core for the body the frame named. The core
  points the puppet leg at that address, connects, and waits. The wait is bounded,
  and it ends when the body is attach-ready: its play login has landed, and its
  configuration and join prefix are cached. Nothing is dialled before a claim, which
  is why a lane nobody claims never opens a backend connection. The client's own
  configuration phase is still open from the baseline, so it continues with that
  body's configuration frames and ends with one `finish_configuration`. The phase
  carried no registry set before it, so the body's is the one set the client loads.
  The core then replays the body's play state on the connection the client
  already held.
  Each body owns its state cache (#260), so the frames the dial brings land in that
  body's cache and no other's. One body is still served at a time, because the
  session holds one backend connection: a claim on a different body is refused
  until a body gets a leg of its own (#1048). The same body may be dialled again
  after its session faults, because that is one body and one cache.
- **A body that does not let the client in gives the picker back (#258, #1015).** A
  refused dial, a body that never warms, and a row whose name is not an address all
  end the same way: the client reads the list again. The title names which fact
  refused it. The lane is serving another body, and the title names the server that
  body is on. The dial did not answer. The server answered and could not be entered.
  Or the lane itself could not join it. A player with a working server told it was
  down debugs the wrong machine, which is what one title for all four did.
  Its claim still stands, because a claim belongs to the connection (#267), unless the
  lane had no free body for it: a claim that dialled nothing holds nothing, so it is
  released and the row goes back to unclaimed. Either way the client may click
  `Claim` again. A second claim on a body that is connected and not
  yet warm waits on that body again. It does not dial a second body, and it does not
  refuse a client the picker just invited. A body that accepted every frame and then
  refused the finish is the one case the client is ended in words instead.
- **What the landing does not prove (#268).** One phase carries one registry set,
  and it is the body's (#598). The phase still carries the recording's `tags`,
  `feature_flags`, `select_known_packs` and `custom_payload` before the body's own
  copies of those four frames, and no rung measures whether a vanilla client accepts
  that. The disconnect a real client reported was a duplicate registry key, and
  nothing here measured what it does with a repeated tag, feature flag, known pack
  or custom payload. #603 is where that is measured. The only client on the offline
  rung is a protocol bot, and the body it lands on is a `minecraft-protocol` fake without
  terrain (`prismarine-chunk` has no 26.2 implementation). Rung 4 is where a real
  client answers. If a client refuses the remaining doubled frames, the fallback is
  to finish the client into an empty world and hand it over through the
  same-connection reconfiguration machine.
- **The second level is the server's own dialog (#266).** A pick sends a second
  `show_dialog` in the same open phase. The title is the server's name and state.
  The buttons are claim, spectate and disconnect, three `minecraft:dynamic/custom`
  actions. The phase still never finishes. It is a second frame, not a
  `minecraft:dialog` registry entry. The configuration `show_dialog` carries the
  dialog inline with no registry branch, and the recorded baseline is never edited.
- **The verb, and the server, ride in the id (#266).** The ids are
  `monoplayer:claim/<slug>`, `monoplayer:spectate/<slug>` and
  `monoplayer:disconnect/<slug>`: one namespace per verb, not a segment inside
  `monoplayer:pick/`. With the verb inside the pick namespace
  (`monoplayer:pick/<slug>/claim`), the picker's reader returns a pick of a server
  called `<slug>/claim`. Telling the two levels apart would then mean splitting a
  slug. The server is in the id too, so the front keeps no per-connection record of
  which dialog a client is looking at. The frame alone says which level it answers
  and which server it names. Two clients in the phase at once therefore cannot read
  each other's dialog.
- **A verb is honoured whether or not the client saw that dialog (#266).** The id is
  the request. A claim the client sends without a pick is read as a claim, not
  refused for the order it arrived in. A claim is authorised against the body the
  frame names, never against a dialog having been shown (#267).
- **A verb is read, reported, then answered (#266).** Claim, spectate and
  disconnect all act on a body. `claim` records the claim (#267).
  `disconnect` ends a body nobody claims (#261): the session goes `down` with no
  retry, the body's channels end with it, and the client that asked stays in the
  picker and is shown the list again, where that row now says `available`. A claimed
  body refuses it in one sentence naming the driver, and the client is
  disconnected with it. `spectate` is the third landing (#259): the
  click opens that client's spectator channel, continues its configuration phase
  with the body's own frames, and hands it the body's play state, with nothing
  dialled. A lane that serves no body yet, a row naming another body, a body still
  connecting and a body that is down are four refusals with four sentences, each
  asking the player for something different.
- **Who may watch a body, and what a spectator is (#259).** Any client the lane's
  identity gate admitted may watch any body the lane serves and has up, whether a
  driver holds it or not. No driver is asked for consent. The whitelist is the one
  authority a lane has, and a spectator cannot change the body. A request the driver
  must answer would put a dialog in front of a player who is mid-game. It would also
  need a default for the driver who never answers. A body with no driver is the
  ordinary case rather than an error: a claim is released when its connection ends,
  and the body keeps its backend session. So the ordinary case is watchable.
- **A spectator is told who the body is, offered its pack, and named itself (#614,
  #618).** Three things a replay cannot carry reach that channel after it. The body's
  skin entry names the puppet and is written to every channel of the body, because a
  client draws a player from that player's entry and the relayed one left the cache's
  ring long ago. An entry names the spectator too, on its own channel and carrying the
  texture its account's `hasJoined` answer carried, because a client with no entry for
  the body it controls resolves a vanilla default rather than its own skin. That
  property is the account's and never the puppet's: the puppet's skin on a spectator's
  own body is what [#516](https://github.com/Bafbi/monoplayer/issues/516) introduced,
  [#614](https://github.com/Bafbi/monoplayer/issues/614)'s third item reported, and
  [#618](https://github.com/Bafbi/monoplayer/issues/618) closes.
  And the packs the
  body holds are offered in the state the spectator is in: a pack the backend sent
  during its own configuration phase is re-encoded into play, which 26.1 and 26.2 both
  define (`add_resource_pack` is `0x51` in play and `0x09` in configuration over one
  field layout), and a pack the relay withheld because no driver could answer it is
  offered the same way. The answer stays the account's: a spectator's frames are dropped
  at the front, so nothing it says can deny the body its pack.
- **A spectator's client is told what it is (#259).** The replay carries the body's own
  game mode and abilities, because those are `latest` frames in the body's cache. So
  the spectator game mode frames go to that channel after the replay:
  `game_state_change` with reason 3 and game mode 3, then `abilities` with the flags
  vanilla sends a spectator (invulnerable, flying, flying allowed) at the protocol's two
  speeds. They are the last word on that socket. A later frame from the body reaches the
  driver and never a spectator's channel, so the body's next mode change cannot put a
  spectator back in the driver's world.
- **The picker is the door on a lane that has one (#259).** Every admitted join is
  served the picker, whatever the session is doing, because a claim is the only thing
  that puts a client into a body. Before this, a join while a warm body stood with
  nobody driving it was attached as that body's driver down the pre-picker path with
  no claim recorded: the body was driven by a player the claim registry had never
  heard of, and nobody could watch it. A lane without the picker is unchanged, and no
  deployed lane is that since #579: the live lane serves one too.
- **A row says what a chooser needs (#259, #1209, #1223).** The row carries the body's state
  (claimed, unclaimed, available, down, or connecting), the driver's name from the claim, and how
  many channels on that body are spectators. A row is read at every dialog, so a claim
  made a moment ago is on the next one. A body the lane serves and has up with nobody
  holding it is `unclaimed`, which is the state a spectator can join. A row the lane
  holds no session on is `available` while this lane is up on no body at all: a claim
  is what dials a body (`connectClaimedBody` in `src/service/monoplayer.js`), so the row
  names a choice and not a fault. `down` is a row nothing can enter now, for one of two
  reasons: a claim is recorded on that body and its dial did not land, or this lane holds
  a body that is not this row. It names no driver, because a driver's name is a fact
  about a body that is up.
- **A row for a body still coming up says `connecting` (#1223).** The body is one this lane
  has not let go of and has not brought up: a session in `boot`, `configuring`,
  `transferring` or `reconnecting`, or a dial still in flight. A claim on it is not refused:
  the lane carries on with that body, so the word tells the player to wait, and the lane's own
  refusal says the same thing in a sentence (`spectateRefusalText`, `body_not_warm`: "still
  connecting"). It read `down` before #1223, which spelled the one state a player is told to
  wait out as the one they are told to give up on: a cold start on the live lane is about 90 s,
  long enough to read the wrong word and quit. The fact is the session's own, read through
  `bodyAvailability` so the row and the claim answer it once (`bodyServed` in
  `src/service/monoplayer.js`).
- **An unreadable answer is refused, never guessed at (#266).** `readServerAction`
  returns a reason rather than a null: `not_a_click`, `unknown_id`, `malformed` or
  `unknown_verb`. The exit is none of those: it is not a verb and refuses nothing, so
  it answers `{ ok: false, quit: true }` with no reason, and the word a refusal is
  keyed by never grows one (#1046). `serverActionProblemText` turns that reason into one sentence
  naming the id and the part that did not read. A frame that is not a configuration
  click at all keeps the dialog on screen, so the client can still choose. Anything
  else is logged and answered with a `disconnect`. It is never left in a dialog
  nobody will read.
- **The dialog's size is not the limit.** A server is about 172 bytes of dialog: a
  label, a width and one custom action. About 12 000 servers fit under the 2 MiB
  ceiling `show_dialog` reads. Measured while #255 was written, so do not
  re-measure.
- **The list is the allowed-server key, and two variables name it (#265, #356).** The
  picker offers the servers in `allowed-servers.json`, read at each offer through
  `control.allowedServers()`. `allowedServerSources` in `src/service/control.js` holds
  the order the two are asked in. A panel edit is therefore what the next join sees,
  with no restart. When the live key offers no list, the copy Git commits answers, if
  the lane names one and it reads. That covers a live file the lane never named,
  cannot read or cannot parse, because a broken list must not leave a client in a
  dialog with no buttons. A lane that names neither variable offers nothing, because
  the list is what a picker lane offers and not the backend it dials.

  A client that joins a lane with nothing to offer hears that in one sentence about
  the lane (#315). It never picked a server, so no sentence names one. The sentence is
  the same in every empty state, because the fix is never the client's.

  Why the list is empty is the offer's to say, and so is where to fix it.
  `pickerOffered` carries the answer's `reason`, the `file` it came from, and the `at`
  entry when the refusal names one, beside the source and the count. Each answer is a
  different edit. `no_key` is a variable to set, either
  `MONOPLAYER_ALLOWED_SERVERS` or `MONOPLAYER_ALLOWED_SERVERS_SEED`. `live_missing` is
  a file to write, `empty_list` a server to add, `seed_missing` a mount to fix, and
  `unreadable` a file to repair. A file that does not parse answers with the code
  `parseAllowedServers` refused with, so the entry to fix is named rather than nine
  repairs sharing one word. The refusal's own line repeats the reason.

  Each row's name is the canonical `host:port` its claim
  dials. A claim labels a body with the row's slug, while the body's state cache is
  keyed by the address the dial names. `pickerRows` normalises a row where it is
  read, so one server is one body id.
- **One switch, off by default.** `MONOPLAYER_PICKER` is read once at startup and
  validated. With it off, or with no baseline on disk, a join with no backend is
  refused with `backend_not_ready`, exactly as before.

#269 built the seam for a spectator and #259 finished it: a body's frames go to every
channel on it, a channel is not a driver by default, and the picker's Spectate verb
lands a client through `landSpectator` without a claim, a dial or a second login.
`O62` proves the click, and `O63` proves a body nobody drives is still watchable.

The gate for the whole epic is answered at rung 2 by `O55`, `O56` and `O56b`. A
26.2 client reads the recording, gets the dialog, and clicks one action. It then
receives that server's own dialog and clicks a verb, and the service records both
ids with the server they named. `O56b` refuses an unknown verb in a sentence that
names it. What no rung proves is that a vanilla 26.2 client accepts the registry
set. That is rung 4's question.

### Control dialogs (#16)

A control dialog is the server asking the player a question. Monoplayer relays
it to the attached player, forwards that player's answer (`custom_click_action`,
`accept_code_of_conduct`) to the backend as the puppet's own frame, and holds
the last unanswered dialog in `src/core/pending-dialog.js`.

- No timeout and no auto-click of a play dialog. A dialog with no player
  attached waits: the
  holder keeps it and re-sends it when a player attaches in the dialog's own
  phase. A play dialog waits for a client in play; a configuration gate waits
  for a client that is still following the puppet's configuration. A frame
  delivered into the wrong phase is withheld and logged
  (`controlDialogWithheld`), because the client would parse it as a frame of
  its own state.
- `clear_dialog` withdraws the held dialog and reaches the attached client, so
  its screen closes. A backend teardown drops the held dialog: it belongs to the
  session that asked it.
- On a fresh connection the answer must arrive in its own state, so the front
  leg reports the client's configuration phase (`setConfiguringHandler`,
  `core.configuringReady`). The attach call-in runs during login, before the
  protocol library writes Login Success, and a configuration frame written there
  would be read as a login packet.
- A play dialog is never the puppet's (#20). `decideDialogAutoAnswer` in
  `src/core/dialog-codec.js` returns
  `play_dialog_waits` for every play dialog, attached or not, so the human
  answers it or it waits in the holder. `MONOPLAYER_DIALOG_ACTION` therefore
  covers a configuration-phase gate only, and stands down while a player is
  attached (`human_attached`). When the leg does click, it reports the answer
  (`onDialogAnswered` → `core.notePuppetDialogAnswer`) before the core sees the
  frame, so the holder never offers an already-answered question to the next
  client. Which configuration gate the player answers, including the protocol
  library's own code-of-conduct accept, is #21.
- The code of conduct arrives already answered unless the leg stops the library:
  the library's own configuration handler writes `accept_code_of_conduct`
  before the router sees the gate. `withCodeOfConductGate` in
  `src/legs/live-backend.js` wraps the backend connection's writer, so that
  write is the leg's decision. A player is attached: the frame is dropped and the
  player answers the gate by the path above, in configuration state. No player:
  the accept goes out, the leg logs `codeOfConductAccepted`, and it reports the
  answer to the core, so nothing waits for a client that is not there. Neither
  branch has a timeout.
- The last client detaching is the second way into that no-player branch (#73).
  The core holds a configuration gate the client left unanswered, and
  `backendLeg.answerHeldGate` answers it as the puppet: the code of conduct with
  the accept the wrapper swallowed, a gate with buttons with the configured
  action. A play dialog is the player's and stays held, and a gate the puppet has
  already left configuration for is not answered at all: the packet id is
  state-scoped. No timeout anywhere.

Serverbound frames carry their state (#16). The packet id is state-scoped, so
the frame must be written into the state the puppet is in: a configuration
answer after the play login, or a play frame while the puppet is still
configuring, drops with `puppet_state_mismatch` instead of ending the backend
session. The frames the front client's own connection answers stay per-leg: `CONFIG_SERVERBOUND_DROPS` in `src/core/relay.js` holds
`finish_configuration`, `select_known_packs`, and `settings`, and the core's
name-based drops cover keep-alive, pong, and cookies. A resource pack's
`resource_pack_receive` forwards instead: the human's client is the one that
accepted, downloaded, and loaded the pack, so its status is the answer the
server hears, written as the puppet's own frame (#98).

### Transfer follow (`config.transfer`)

`transfer.follow` (default `true`) follows a play-state transfer on the puppet
leg. The frame still never reaches the front. The sequence:

1. Validate the target (`host` string, port 1-65535). Refuse with a local
   notice on an invalid target, a repeated target, or a chain deeper than
   `chainLimit` (default 8).
2. Tear down synchronously: reset the cache, schedule one reconnect with the
   target, then end the old backend leg. The teardown does not depend on the
   socket's end event; a missed event would strand the front on a dead cache.
   With a client attached, a kept connection (`transfer.keepConnection`,
   on by default) moves the session to `transferring` and never kicks the
   front. With it off, the client is detached with
   `This session is moving. Reconnect in a few seconds to continue.` and
   rejoins once the puppet is warm on the target.
3. The orchestrator dials the target with the same Microsoft account. The
   handshake uses **intent 3 (TRANSFER)**, not 2 (LOGIN). minecraft-protocol
   hardcodes 2, so the backend leg wraps the handshake writer. A
   transfer-only target rejects intent 2: sky-2 answered "Vous ne pouvez pas
   vous connecter sur le serveur par cette méthode!" on 2026-11-08, and a
   headless client with intent 3 reached play on sky-2. Cookies continue
   across the chain: `store_cookie` is kept on the puppet leg and answered on
   `cookie_request`; the jar clears only on a return to the configured base.
   The cache resets, the new configuration and join prefix arrive, and the
   warm fallback pins it after 5 s if the backend never sends the batch
   marker.
4. With a kept connection, the client follows on the connection it holds. The
   transfer intent starts a same-connection reconfiguration at once, before the
   target is dialled: the front leg writes `start_configuration`, and the
   client's own configuration phase begins while the puppet connects. The
   relayed frames are the target's configuration and its
   `finish_configuration`, and the client's `finish_configuration` answer
   returns it to play. The target's play login and join state follow on the same
   socket, so the client sees a loading screen instead of a frozen world, and
   its serverbound frames are not dropped into a play session that no longer
   exists. Position, inventory, and chat are the new server's; chat history is
   never replayed. The move completes only once the target's cache holds chunk
   data, because a client released earlier lands in an empty world.
5. If the target fails, a kept client is restored from the pre-transfer
   snapshot instead of being detached. A dial the target closes before its
   first frame is not a failure: the snapshot stays held and the follow budget
   retries. When the budget runs out, the client is restored onto the snapshot
   the move kept: the previous configuration frames, the finish, then the
   previous join state, on the socket it never left. The proxy notice
   `The new server could not be reached. You are still on the previous server.`
   explains it, and one reconnect returns the puppet to the configured backend.
   Without a kept connection the client is detached with the moving reason and
   rejoins the puppet on the base backend.

A followed target that cannot connect is retried 3 times. Then the controller
reverts to the configured base backend and the puppet is never left offline.
A plain backend fault reconnects to the server the puppet is on now, not
always to the base.

A configuration-state transfer happens before the play login, when there is no
warm session to move. It stays blocked and counted.

The live backend leg has a 60 s connect timeout: a target that accepts TCP and
stalls must not hold the custody lock forever. It logs the target's
`disconnect`/`kick_disconnect` text (`backendDisconnect`, `backendKick`); the
socket close alone hides the rejection reason.

The loopback proves the intent on the wire with
`src/ladder/handshake-proxy.js`: the fake backend's nmp server predates intent
3, so the proxy records the real intent and rewrites it to 2 for the fake
target.

**Seamless switch (#22), built and on by default.** The hub and sky-2 differ in
`dimension_type` (4 vs 9 entries) and `timeline` (4 vs 5), so a `respawn`
alone would leave the client without the target's dimensions. The
same-connection reconfiguration above replaces the registries, which is why it
is a full configuration phase and not a synthetic respawn.

The transfer testbed measured it with a real client on 2026-11-09: one socket
through the move, no kick, `transfersSeamless 1`, `frontKicks 0`, and the
target's play login on the same connection.
`MONOPLAYER_TRANSFER_KEEP_CONNECTION=0` turns it off for a lane, which is the
detach-and-rejoin path loopback `O21`-`O24` pin. The evidence run:

```bash
mise run testbed:run      # takes the live front offline; the operator's run
mise run driver:scenario  # the real client's loading screen, against the gate Paper
mise run observer:run     # the server's view of the transfer intent and login
```

The reconfiguration is composed of four pieces:

- `session.transferStart` / `transferComplete` / `transferFailed`: the
  `transferring` state keeps the client attached, arms one reconnect with
  `backendDown({ retainFront: true })`, and lands back in `attached` at the
  target's play login or on the restored snapshot. A retained client never
  trips the follow budget: the transfer-follow controller owns the give-up.
- `state-cache.restore(snapshot)`: the pre-transfer state, entry order and
  capture sequence intact.
- `src/core/transfer.js`: the move coordinator. One record owns the move in
  flight for a seamless transfer and a same-server reconfiguration. Every
  move-scoped view derives from it, including the one `move` answer a lane
  snapshot carries. The pre-move snapshot is taken before the cache reset that
  starts the move. The coordinator commits after the client returns to play
  and the target's state is replayed, and restores when the target fails.
  `GLOSSARY.md` holds its record terms.
- The front leg's `startReconfiguration()`: writes the proxy's own
  `start_configuration`, holds the core's configuration frames until the
  client's play-state `configuration_acknowledged` arrives (the ack exists in
  the play packet table only), flips the leg's client to the configuration
  state, and reports the client's `finish_configuration` back as
  `reconfigured`. The end frame a restore synthesizes when the snapshot holds
  no cached `finish_configuration` is built by the leg
  (`finishConfigurationFrame()`), so it is written as a configuration frame like
  every other one rather than as a packet against the client's current state.

Limits of this path: the loading screen starts on the transfer intent, so a
target that never answers does cost one. A front leg without
`startReconfiguration` (only a hand-built harness) degrades to a state replay at
the target's login, which rebuilds the world without a configuration phase. The puppet's own connection keeps one
keep-alive interval per connection: the front leg drops the library's state
listener after the first play transition so a reconfiguration cannot start a
second one. A kept client's configuration round has a deadline
(`transfer.reconfigureTimeoutMs`, default 30 s); a restore round that never
completes detaches the client with a reason.

The loopback runs each path: O21-O24 assert the detach-and-rejoin with the key
off, O33-O35 the kept connection, which is the default. O43 follows a second
transfer from there to a gated target, where the
kept client leaves its configuration gate to the puppet (#73), and O44 leaves a
play dialog behind.

### Chat and commands (`config.chat`)

Four modes. `read-only` is the default. `commands` adds the speaking path for
commands alone (#97). `full` adds the speaking path from #19 and stays opt-in
until a live run proves the signed path on the deployed backend. `off` blocks
both directions.

| mode | the human's commands | the human's chat text | clientbound |
|---|---|---|---|
| `off` | dropped | dropped | no chat |
| `read-only` (default) | dropped | dropped | `system_chat`, `profileless_chat` |
| `commands` | spoken as the puppet | dropped | `system_chat`, `profileless_chat` |
| `full` | spoken as the puppet | spoken as the puppet | all three |

`chat: 'commands'` is for a human who needs `/profil`, `/msg`, `/tp`, and the
rest of the server's commands to work against their own account, and who does
not want the account speaking in open chat. The speak rule is per frame family
(`CHAT_SPEAK_COMMANDS` beside `CHAT_SPEAK_MESSAGES` in `core/relay.js`), and
one function, `speaks(name, mode)`, turns a mode into an answer.

Command feedback is `system_chat`, and `system_chat` is relayed, so the human
sees a command's result in `commands` mode. Two pieces of evidence, neither of
them a run of this mode. Paper answers a command through `sendSuccess` on the
command source, which calls `sendSystemMessage` and writes
`ClientboundSystemChatPacket` (`CraftPlayer.sendMessage` in
`PaperMC/Paper`, `paper-server`, at the 26.1 protocol). And the 50-minute
Excalia session below carried 220 `system_chat` and zero `player_chat`, though
nothing in that session recorded which command produced a frame.

That is not true of every reply. A server that answers a command with signed
player chat reaches the human as `player_chat`, which `commands` does not relay,
so they will not see it. A whisper to another player is the case to check, and
no run here has settled which frame it takes: the packet journal skips chat
frames, and the observer does not watch them. A real client on a repo-deployed
lane would answer it. This is the cost of the mode, and it is why `full` exists.

`chat: 'full'` speaks the attached client's chat and commands on the backend
leg as the puppet. The core takes the text out of the frame and calls the
backend leg's `chat(text)`; the leg signs it with the puppet's profile keys,
fills the acknowledgement bitset and checksum from the puppet connection's own
last-seen window, and picks `chat_command_signed` or `chat_command`. The
human's signature, session key, offset, and acknowledgements never reach the
backend: a `chat_message` signed with the human's key is rejected there, and
its offset means nothing on the puppet's window.

A leg without profile keys sends the message unsigned instead of failing, and a
server that enforces secure profiles answers an unsigned message by closing the
connection. The backend leg logs `chatCapability` once per backend connection,
before any chat, so a live run answers that question before anyone flips the
default.

In every mode, clientbound `system_chat` and `profileless_chat` are relayed to
the attached client while it is attached. Neither frame is cached, so an attach
shows only chat that arrives after it; history from the puppet's connection is
never replayed.

- `system_chat` carries no signature state. It is what Excalia sends: 220
  frames and zero `player_chat` in a 50-minute live session (backend
  forwarder counters in the heartbeat).
- `player_chat` is relayed live in `full` mode and blocked in the other three.
  Its global index and previous-messages window belong to the puppet's
  connection, not the human's, so the human's client will see a per-sender
  signature chain that is out of order. The expectation is that the message
  still displays and the client marks that sender's chain as broken, which only
  changes the acknowledgements the human's client would have sent. Those are
  dropped, because they describe the human's stream. No run has confirmed the
  display behaviour yet, and the protocol bot cannot: it decodes frames, never
  renders them.
  `profileless_chat` is the unsigned player variant and is relayed in every
  mode.
- Serverbound `chat_session_update`, `chat_ack`, and
  `message_acknowledgement` are dropped in every mode: the first two carry the
  human's session state, and the last describes the human's stream, not the
  puppet's.
- `chat: 'read-only'` drops the human's text and keeps the relay.
  `chat: 'commands'` speaks the human's commands and drops their chat text.
  `chat: 'off'` blocks both directions. `MONOPLAYER_CHAT` overrides the config.

### The runtime control document (`config.control`, #229)

Two files an operator changes without a deploy:

| Path | Shape | Read |
| --- | --- | --- |
| `config.attachWhitelistFile` (`MONOPLAYER_ATTACH_WHITELIST`, `attach-whitelist.json`) | `{version, players:[{uuid,name,addedAt}]}` | at each login |
| `config.control.allowedServers` (`MONOPLAYER_ALLOWED_SERVERS`, `allowed-servers.json`) | `{version:1, servers:[{host,port,addedAt}]}` | at each offer the picker makes |
| `config.control.allowedServersSeed` (`MONOPLAYER_ALLOWED_SERVERS_SEED`, the committed `allowed-servers.json`) | the same shape | whenever the key above names no list |

**Each key is its own switch.** Naming the whitelist's path turns the attach
whitelist into a file; with it `null`, the compiled default is a lane that names
no file and the whitelist is the startup snapshot it has always been. Naming the
server list's path does the same for that list, and the list has a fallback the
whitelist does not: when the named file offers no list, the committed seed
answers.

#264 retired the third key, the desired backend that moved a running lane, with
the routing that superseded it.

The whitelist is read through `createWhitelistStore` (`src/custody/store.js`), in
the shape it already has, with `reloadEachUse` on. The core's login review takes
a provider (`createFrontIdentity`), and the front leg's own check reads the same
store instance, so a UUID added to the file is allowed at the next login and no
gate decides from a stale list.

An empty whitelist is a warning (`whitelistEmpty`) and the service starts. An
exit would crash-loop the pod on the same file, and the file is the one thing the
operator can fix.

Neither file reaches `loadConfig`: the path is config, the contents are runtime
state. A file that is there but cannot be read or parsed is named once, per file
(`controlUnreadable` with its error code, or `controlRejected` with its reason),
and ignored, and the lane keeps the value it had. A named whitelist file also
replaces a `config.attachWhitelist` array, so the file is the only authority
rather than one of two.

The allowed-server list is its own key with its own fallback: see
[The list is the allowed-server key](#the-configuration-baseline-and-the-picker-257).

### Session invariants (`session.js`)

- A retained transfer (`transferring`) keeps `detachCount` unchanged: the
  client is not detached for a move it can follow. `retainFront` on
  `backendDown` arms the reconnect without leaving the state, and a failed dial
  under a retained client retries instead of failing closed.
- (#261) A claim is the reason a body is kept alive. A fault that would arm a
  retry asks the session's `claimHeld` oracle first, and a body nobody claims
  lands in `down` instead: no session, no retry, and the picker's row says
  `available`, because a claim is what dials it back (#1209). The oracle is the front
  leg's claim board, read where the session asks
  (`frontLeg.claimOn(body)`), so nothing keeps a second copy of a claim. A lane
  with no picker wires no oracle, and its bodies reconnect exactly as they did
  before this rule. The same rule ends the retries a claim no longer pays for: a
  claim released while an attempt is pending spends no further attempt.
- (#261) `end({ reason })` is a requested end, and `down` is where it lands: a
  player asked from the picker, the body arms no retry, and a claim is what dials
  it back. The session refuses it while a client is attached
  (`client_attached`) whatever the caller asked, because ending a driven body
  takes a world away from a client that still holds the claim. An armed retry is
  cleared on the way down, and `connectClaimedBody` dials out of `down` the way
  it dials out of `boot` and `failed`.
- (#261) What a loopback can prove: O65 takes a body nobody claims through a
  fault, and the body lands in `down` with no retry armed, the row says `available`,
  and a claim dials it back. What it cannot prove: a fault under a *driver* still
  ends that driver's connection, whatever the claim says. The claim buys the body a
  retry, and the driver rejoins to find it; the seam proves that retry and the fresh
  login (`test/service/body-lifecycle.test.js`). Keeping the connection needs a
  same-connection reconfiguration round that a fault starts, with somewhere to put
  the driver when the body cannot come back (#334).
- `backendLogins` increments **only** on real backend `login` frames. An
  attach/detach cycle alone leaves it untouched (tested: stays 1 across
  warm → attach → detach → reattach).
- A backend fault while alive schedules **exactly one** reconnect (injected
  clock). A second fault during `reconnecting` is recorded, not re-armed.
  Attach attempts during `connecting`/`reconnecting` are rejected with
  `not_ready` / `backend_down` (the F4 "clear failure"). The single reconnect
  firing before recovery leads to fail-closed (`failed`) — no loop. Total
  backend logins after one fault: 2 (`1` + the deliberate reconnect).
- Scope caveat (P1#1 review finding): F4-shape proves the reconnect
  **policy** (one reconnect, no loop, `backendLogins === 2`) — before the
  fix it did **not** prove the replay **content** after the fresh login.
  Content is now covered separately: a backend end resets the state cache,
  and the `P1#1` integration test asserts that a reconnect → fresh login →
  reattach replays exactly one login and the *new* join prefix, never the
  dead session's pinned frames.

## Interface for the live legs (G1 / M4 will implement these)

`createMonoplayer({ config, backendLeg, frontLeg, clock, logStream })` — the
real legs plug in here; the fake legs (`src/legs/fake-legs.js`) are the
executable spec.

Every member the core calls on a leg is declared in `src/service/wire-leg-to-core.js`:
one table per interface, one row per member. A row is a call-in the core registers on the
leg, the delivery a frame goes through, or a call the core makes when the leg carries one.
The comment above a row, or above the block it sits in, says what a leg without that row
costs, in that row's or that block's own terms.
This page names those rows and states no shape; a row's shape, and the method a registration
reaches, are the table's (#726).

`BACKEND_LEG_CALL_INS`:

```
setFrameHandler
setEndHandler
setErrorHandler
connect
write
writeRaw
end
setTarget
answerHeldGate
chat
```

`FRONT_LEG_CALL_INS`:

```
setCoreAttach
setCoreAttachConfiguring
setConfiguringHandler
setClientSettingsHandler
setLoginStartHandler
setServerboundHandler
setDetachHandler
write
writeRaw
end
setReconfiguredHandler
setConnectClaimedBody
setSpectateBody
setSpectatorAttach
setDisconnectBody
setBodyServed
setSpectatorLeft
setSpectatorPose
claimOn
startReconfiguration
finishConfigurationFrame
preAuthStats
```

A row the core registers is a call-in, and a call-in holds one handler. Its setter refuses
the second registration, and the member holding that setter cannot be written over (#918).
`src/service/wire-leg-to-core.js` says which registration reaches a call-in and what each one
costs (#824). `src/legs/call-in-handler.js` is where a leg refuses the second and where it
seals the member. A lane that builds a leg no core is handed registers on it directly.

Three members are left for the blocks below, and a row cannot name any of them. A
reading is a value rather than a method: `channels` is the board of connections a body
holds, and `target` is the address a leg keeps open. `close()` is a method no core code
calls, and the three teardowns await it: the rig's, and both shutdowns in
`src/service/start-live.js` since #773 (#662). So each block names it, and
`test/tooling/product-core-map.test.js` asks for it by name. That case holds both blocks
to the calls `src/service/monoplayer.js` makes, so a member the core starts calling and a
block omits fails there, and so does a name a leg no longer answers (#690, #712).

```js
backendLeg = {                    // = the GlowSquidye puppet session
  target                          // { host, port }: the address the leg is dialled at, as a copy
  close()                         // resolves once the socket the leg ended has reported its
                                  // own end, bounded by the leg's own wait: the wait rig.close()
                                  // and both shutdowns in src/service/start-live.js await
                                  // (#662, #773)
}

frontLeg = {                      // a body's channels: its driver and its spectators (#269)
  channels                        // the channels this leg holds, one record per connection
                                  // delivered a body: { id, body, role, ... }. The core reads the
                                  // driver's channel id here and holds no roster of its own
                                  // (#636, #525)
  close()                         // destroys every client socket and closes the listener.
                                  // It resolves on the close callback and holds no bound, unlike
                                  // the backend's (#690)
  releaseClaimOn(body)            // releases the claim the leg holds on one body, and answers
                                  // the claim it released or null. The core calls it when a
                                  // transfer takes the body to another server and no driver or
                                  // watcher is left in it, so the row the player clicked stops
                                  // reading claimed and the body can be ended from it (#1015)
}
```

A raw write says what it writes. `writeRaw` takes the frame's bytes and the `meta` that
names them, and the meta is required (#1151). A write that names no state, or no frame, is
refused there and counted as `front.clientboundMetaMissing`, never written. Every per-frame
check on that path reads the meta, so a write without one has no answer there. The refusal
writes one `clientboundMetaMissing` record, carrying whichever of the two fields the write
gave and null for the one it did not.

A write without `channel` goes to every channel on the body: its driver, and the
spectators watching it. A write with one goes to that connection alone, which is
how a spectator is handed its body's replay without the driver receiving it twice. A
write that reached no channel is a dropped frame, and the caller can tell it from a delivered
one.

The bag also takes `path` (#1143), which is where the bytes came from: `relay` for a frame
the backend sent and this leg is writing on, `replay` for bytes the state cache held, and
`synth` for a frame this proxy authored. It is the journal's record of the write, so a write
that names none is a relay, and a frame the leg withheld names no path at all: the withhold is
the fact. `end` ends every channel of the body, for a kick or a denial;
`close` ends the socket and the listener and resolves once it has.
The leg keeps one channel per connection: its role, what it has been sent, and its
own client information (`src/core/channels.js`). The claim decides who drives
(`src/core/claims.js`); a channel is what each connection is handed, and a
spectator's frames never reach the core's pipeline. The claim on a body belongs to the
leg, so the core asks it rather than keeping a copy of the board. A body a transfer
takes to another server with no driver and no watcher left in it is released through the
leg, so the row the player clicked stops reading claimed (#1015). A move asks the leg to
open one more configuration round on the driver's own connection, and the leg answers
whether it started and why not.

The front leg calls, in order, `core.processLoginStart` (the whitelist review), then
`core.attachPlayer`, after the leg sends the forged puppet Login Success. The leg
verifies the session before either call: `online-mode` makes its library answer the
sessionserver's `hasJoined`. The whitelist review is the core's, and it reads the uuid
and the name that answer produced. `checkVerified` (`src/custody/attach.js`) is the
leg's own review, and it answers only a lane whose core wired no `setLoginStartHandler`.
The core is handed a name and a uuid that are already verified, and offers no call-in for
a second pass (#691).
The forged profile comes from `config.puppet`; profile capture is leg work.

Everything else (`backendFrame` routing, chat blocking, pose, keep-alive
answering, warm marker) is inside `createMonoplayer` already.

## AC1–AC5 direct-Paper sequence (what B1 proves vs what needs M2)

Acceptance codes per the delivery-gate-owner council memo
(a local council memo under `.scratch/`).

| AC | Real sequence (M2 direct Paper) | B1 proof standing in |
|---|---|---|
| AC1 join & render ≤10 s/120 s | official client joins front leg, renders | fake integration: attach replay order is exactly `registry_data… → login → game_state_change → position(synth) → chunk_batch_start → map_chunk → chunk_batch_finished` (`test/service/monoplayer.test.js` AC1-shape) |
| AC2 movement delta client==server | driver/xxbot moves, RCON `data get entity` | serverbound `position` forwarded once, pose updated, no duplicate stream (relay + integration) |
| AC3 break+place, exactly one action | driver breaks/places, RCON `execute if block` | serverbound dig/place forward (drop rules are the only gate); backend mutation frames cached while detached and replayed on reattach |
| AC4 5-minute detach, `backendLogins` unchanged | detach ≥300 s, backend keep-alives answered | session `detached` state + `backendLogins===1` across the cycle; per-leg keep-alive answering is in the frame router (fake legs assert it) |
| AC5 reattach at current pose ≤120 s, block edit persists | reattach, pose within 0.5 blk, edit visible | integration: client-moved pose (2.5/3.5) and backend-teleported pose (8.5) both land as correct reattach anchors; detached `block_update` replays |
| F4-shape (B3 subset) | backend SIGKILL | one reconnect scheduled; attach-in-gap rejected; `backendLogins===2` total; no loop (integration F4-shape). Replay content after recovery is the P1#1 test's job, not F4's |

What B1 does **not** prove: real config replay acceptance by an official
client (the plan's product kill rule), chunk pacing/batch acks against real
backend semantics, encryption/`hasJoined` live, transparent chat-read-only,
Timing against real Paper. Each is the G1/M1/M4 row's job.

## Before the real client

`mise run loopback` now exercises the product offline path without auth:
attach through the offline front leg, cached configuration replay, join order,
serverbound position/dig/place relay, detach, and reattach at the retained pose
with a block edit cached while detached. The runner and its contract are in
[the ladder](testing-ladder.md).

That rung is a protocol-bot check, not a vanilla oracle. The live evidence
above (real Paper, online-mode, official client) stays the acceptance record.

## Resource packs

The pack is a control frame the human answers (#98). The held copy lives in
`src/core/pending-resource-pack.js`, outside the state cache, so a play-state
pack is not evicted from the generic ring before a client attaches. With no client
attached, the puppet accepts and loads; with one attached, it says nothing and the
human's status is the answer. An absent UUID on `remove_resource_pack` withdraws
every pack. A body's spectators are offered the held copy in the state they are in
(#614): the pack is written as the bytes the backend sent when it was a play-state
frame, and re-encoded into play when it arrived in configuration, which is the state
a spectator is never in.

The holder is bounded in entries (#1123): `config.bounds.maxPacks`, defaulted in the core
module, and the pack held longest is the one dropped when a session outgrows it. The bound
copies the rule `pending-player-info` set for its own holder, and it exists because a UUID is
the server's to choose: "one entry per pack UUID" bounds nothing against a backend that pushes
its pack again under a new one. A pack the server is still owed an answer for is never
dropped, because that answer is what a detach sends and a required pack the server hears
nothing about can end a session; when every held pack is in that state the frame is not held
at all. Every drop is one `resourcePackDropped` record naming the UUID, the state it was held
in, and whether the server was still owed an answer for it.

A held pack is offered to every client that lands, and that re-offer is deliberate.
`answered` is not the gate: it says what the backend has been told about the puppet's
connection, and the puppet answers a pack itself when no client is attached, so gating the
offer on it would withhold the pack from every client that arrived afterwards — the reattach
the holder exists for. The option #1123's comment proposes, remembering which account reported
a terminal result and skipping that account's next landing, is declined for the reason the
ADR gives: a reinstalled client, or the same account on another machine, is the same account
and holds nothing, and the proxy cannot tell the two apart. What the re-offer costs is a
resource reload per landing on a client with a large mod set, which is the 53 s #1123 measured.
That reload is the client applying a pack its server requires, and the cost is accepted here
rather than paid for by a client that may never receive the pack again.

## Limits / open questions

- Cross-domain replay interleaving is flattened (all chunks before all blocks,
  etc.). For the join-time state this is correct-ish for block-vs-chunk (blocks
  apply only where chunks are loaded), but a client that rejects a flattened
  order with a real backend would falsify the synthesis — test with the 26.1
  client, not the fakes.
- `entity` domain bounds are defaults, not measurements. Nothing measures how many
  entities a real backend tracks, and the peak on Excalia is its own ticket.
  Until it lands, `sizes` rides the warm and login log lines;
  `entitySlots`, `entityRemovals`, and the three overflow counters are on
  `stats()`, and the attach record #218 adds is where they reach an operator.
- Only the frames `join-synth.ENTITY_GENERIC_FRAMES` lists leave `generic`'s
  place in the replay. Every other generic frame keeps it. Chunks and
  blocks still replay before it, and `latest` and `inventories` keep their
  latest-wins and base-then-slots rules, so their `seq` is a recency stamp rather
  than a place in the stream. Merging those by sequence would put a chunk after
  the `block_change` frames that need it.
- `vehicle_move` carries an absolute pose but is neither decoded by the parity
  model nor merged into entity state, so a replayed vehicle can sit one frame
  stale. It is absolute, so the error does not accumulate.
- Chunk unload during the join prefix is replayed as captured (no-op then
  reload); an unload of a post-warm chunk removes the cached chunk.
- Session verification is the leg's, not `identity.js`'s: the online front leg's library
  answers the sessionserver's `hasJoined` before `beforeLogin`, and `src/legs/live-front.js`
  counts and records a refusal (#722). `identity.js` keeps one gate, the Login Start
  whitelist review.
- Session "one reconnect" is per fault episode; B3's F1–F6 fidelity (e.g. F6
  60s-window semantics) is the session wiring's responsibility later.
- Redaction is pattern-based (fields, Bearer, JWT shapes). Real-token logs
  must also grep audit before shipping evidence (B6).
- CLI: `--print-config`, `--help`, and `--start` behind its default-invocation
  guard. No mise/package changes per slice rules.
