# Telemetry and packet journal

Monoplayer exports OpenTelemetry logs and metrics over OTLP/HTTP JSON, and writes an exact packet journal to NDJSON. Both are off unless their environment is set. With no endpoint and no journal directory, the process opens no socket and no file.

## Signals

| Signal | Transport | Content |
| --- | --- | --- |
| Logs | OTLP/HTTP JSON, `POST <endpoint>/v1/logs` | Lifecycle events (`start`, `attach`, `detach`, `backendLogin`, denials, shutdown). Never one record per frame. A skin record is one of the `puppetSkin*` and `spectatorSkin*` events, and `docs/transparency.md` gives each one's fields. |
| Metrics | OTLP/HTTP JSON, `POST <endpoint>/v1/metrics` | Frame counters, attach and denial counters, replay and wire counters, heartbeat gauges. |
| Journal | Local NDJSON | Every backend and front frame, every frame the front leg wrote into a channel and every frame it withheld from one, plus lifecycle events and the heartbeat's `channels` event. |

Logs are batched at 512 records or 5 seconds. Metrics are aggregated per batch and exported every 30 seconds. Both timers are unref'd. A failed export is retried once on a 5xx response or a network error, then dropped. Each attempt times out after 5000 ms. Failures never reach the product; `stats()` counts them.

## Environment

The two OTLP names are read in `src/observability/telemetry.js`. The journal
names are `envOverlay`'s in `src/service/start-live.js`, and that function is
the authority for them. A `MONOPLAYER_*` name it does not read changes nothing,
and `loadConfig` ignores it in silence. The defaults behind the journal names
live in the config document. `node src/service/monoplayer.js --print-config`
prints the values an environment resolves to.

| Variable | Effect |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP/HTTP base URL, for example `http://otel-collector.deepmine-shared.svc.cluster.local:4318`. Telemetry is off when unset. A trailing slash is ignored. |
| `MONOPLAYER_OTEL_ENDPOINT` | Fallback for `OTEL_EXPORTER_OTLP_ENDPOINT`. |
| `OTEL_SERVICE_NAME` | `service.name`. Defaults to `monoplayer`. |
| `OTEL_SERVICE_VERSION` | `service.version` and the OTLP scope version. Defaults to `unknown`; set it to the image tag. |
| `HOSTNAME` | `service.instance.id`. Falls back to the process id. |
| `MONOPLAYER_JOURNAL_DIR` | Journal directory. The journal is off when unset. The directory is created if missing. |
| `MONOPLAYER_JOURNAL_MAX_BYTES` | Seal threshold for one shard. A shard that would pass it seals early, so one hour cannot grow without bound. |
| `MONOPLAYER_JOURNAL_MAX_TOTAL_BYTES` | Byte budget for the journal directory, pruned on start, after every seal, and at close. Must be at least `MONOPLAYER_JOURNAL_MAX_BYTES`. |
| `MONOPLAYER_JOURNAL_MAX_AGE_MS` | Age cap for a shard, pruned the same way. `0` leaves the byte budget as the only rule. |

`MONOPLAYER_ACCOUNT_ALIAS` is set internally from the resolved puppet alias; it becomes the resource attribute `monoplayer.account.alias`.

The collector accepts OTLP gRPC on `:4317` and OTLP HTTP on `:4318`. Monoplayer uses only the HTTP port. No OpenTelemetry package is installed; the payloads are written by `src/observability/telemetry.js` with the global `fetch`.

## Resource attributes

Every log and metric batch carries:

- `service.name`
- `service.version`
- `service.instance.id`
- `monoplayer.account.alias` when a puppet alias was resolved

The OTLP scope is `{ "name": "monoplayer", "version": <OTEL_SERVICE_VERSION> }`.

## Log records

One log record per lifecycle call to the core's `log(event, fields)` funnel:

```json
{
  "timeUnixNano": "1762560000000000000",
  "observedTimeUnixNano": "1762560000000000000",
  "severityNumber": 9,
  "severityText": "INFO",
  "body": { "stringValue": "attach" },
  "attributes": [
    { "key": "name", "value": { "stringValue": "Bafbi" } },
    { "key": "replayed", "value": { "intValue": "7" } },
    { "key": "includeConfig", "value": { "boolValue": false } }
  ]
}
```

Attribute values are strings, booleans, or integers (`intValue` is a decimal string). Nested objects are JSON-stringified into `stringValue`; non-integer numbers are stringified too. Every string is capped at 1024 characters. `undefined` and `null` fields are dropped.

### The identity on a record

The sinks stamp the identity on the records they write, so no call site composes it. `recordIdentity` and `stampIdentity` in `src/core/channels.js` decide the shape.

| Key | Where it is written | What it holds |
| --- | --- | --- |
| `account` | Every log record the service and both legs write, every OTLP log record, and every journal frame and event. | The lane's account, as one identifier: the alias custody resolved, else its UUID, else the name an offline lane joins as. A lane that holds no account writes no `account` key. |
| `body` | Every core record written while the core holds a body, every record a backend leg writes, the front leg's records about a channel that names one, every journal frame record, and the heartbeat's `channels` rows. | The body's server slug, `pickSlug(host:port)` (`src/core/picker.js`). It is the name a claim uses, and the `body` attribute of the `monoplayer.body.*` gauges. |
| `channel` | The front leg's records about a connection, the heartbeat's `channels` rows, and every journal record of a frame the front leg wrote into a channel or withheld from one (`dir: "f2c"`). | The channel's id, which is the holder id the front leg gave that connection (`src/core/channels.js`). |

A key is written where the thing it names exists, and left out where it does not (#263 D2). A record written before a body exists therefore carries `account` and no `body` key. A channel the lane opened with no body, which is the lane's own connection before any claim, names no body either. A picker join is served before the client picks a server, and a picker lane dials no body until a claim does. Writing `body: null` on such a record would make "every record with a body" a query that returns records without one.

One field is written with `null` instead of left out, and it is the one whose absence has two meanings. A journal record of a frame the front leg wrote into a channel (`dir: "f2c"`, #1143) always carries `channel`: the id when the connection holds one, and `null` when it does not. A picker client's dialog is the case — the frame reaches a socket the lane admitted and has not landed, so no channel exists yet — and a key left out would make "this connection holds no channel" and "a record from before channels were recorded" the same question. That is #1127's rule for a square with no centre, applied to the one identity key whose absence is itself a state.

The backend leg names the body its target derives, `pickSlug(host:port)` (`src/legs/live-backend.js`, `bodySlugFor`). A connection captures the target it dials, so every record about that socket — its session, its join, its dialogs, and the end that closes it — names the body the socket dialled, even when a claim has already moved the leg to another. A record with no connection behind it, such as a constructor's, names the target it was given. A target that names no address writes no `body` key.

The core names the body it holds and never a channel. A channel is the front leg's record (`src/core/channels.js`), and the core holds none. A front-leg record names the channel its connection holds at the moment of the call, read from the registry. The records a closing connection writes name the channel that closed, which `closeChannel` hands back for them. A picker client holds no channel until its claim or its Spectate lands, so its records carry the account and its own facts, and no channel. Neither does a login this leg refused before it opened one: `frontLoginReview`, `attachDenied`, and the `libraryLoginRefused` line (#722, #742) name the account and the connection's own facts, because a channel is opened only for a client the leg admitted.

A record carries `channel` in the log and the journal, and never as a metric attribute. The allowed-server list bounds how many bodies there are. A channel is one connection, so a channel attribute would be one series per socket (#415, #263 D1). No metric carries a channel.

### The attach record

One `attach` record per attach, on this path and nowhere else: no extra file, no
config key, no switch. It answers one question that inference could not: why a
player could not see another player after attaching. It answers it without
storing a frame.

`name`, `reason`, `tookMs`, `replayed`, `refused`, `synthesizedPositions`,
`skippedLegOwned`, `includeConfig`, `backendLogins`, and `pose` describe the
attach itself. The rest describe the attach stream, and what the dialog holder
and the pack holder offered beside it. Every field in the table is a count
except `tookMs`, which is a duration, and `reason`, which is a label. No field
is a byte size: sizes belong to `cache.stats()`, which measures what the state
cache holds rather than what one attach sent.

Each nested object arrives as **one** `stringValue` attribute holding its JSON,
so the 1024-character cap applies to that attribute. `attributeValue`
stringifies an object, which means there is no `domains.config` attribute to
query. Parse the `domains`, `entities`, `players`, `dialogs`, or `packs`
attribute instead.

| Field | Kind | Meaning |
| --- | --- | --- |
| `reason` | label | The path that wrote the record: `attach`, `early_attach`, `transfer`, `reconfigure`, or `transfer_restored`. |
| `tookMs` | duration, milliseconds | Time `replaySnapshot` took, measured with the clock the core was built with, or `Date.now` when the core has none. |
| `replayed` | count, frames | Frames the attach stream wrote: the frames whose write outcome was written. The synthesized position is not one of them, and `synthesizedPositions` counts it. The spectator landing's record carries this field with this meaning too (#737). A frame the leg queued, withheld or refused is not here; those outcomes are counted beside this one, and a socket that can take no bytes is a refusal (#820). |
| `refused` | count, frames | Selected-channel writes the attach stream offered and the front leg refused (#717). A write that threw is also here (#739), and `error` on the `replayFrameRefused` line is the throw separator. A deliberate withhold is not here: `withheld` below counts it apart (#1125). The leg answers every selected channel with `written`, `queued`, `withheld` or `refused`. A refused outcome writes one `replayFrameRefused` line. Closed-socket reasons are `socket_ended` for a connection the library gave up on, `socket_not_writable` for a socket this process destroyed before the library noticed, and `stream_not_writable` for a stream that ended under a live socket. The `clientboundSocketClosed` record names the frame, path and reason, and `front.clientboundSocketClosed` counts them. A frame written in the turn the lane ends the client is not refused on the raw path. The library still writes it there, while the packet path's stream has ended (`test/legs/closing-socket.test.js`). `replayed` counts cached written outcomes only. This counts every refused outcome, the synthesized position included. The replay runs once per attach, so nothing re-sends a refused frame: the client keeps the gap until it attaches again, unless the backend keeps sending that frame's kind. The drop is chosen and not an omission (#738); `docs/adr/a-refused-replay-frame-is-not-retried.md` holds the routes it was chosen over. |
| `domains.config` | count, frames | Frames from the configuration phase. 0 when the attach leaves that prefix out, as the warm and early attaches do. |
| `domains.prefix` | count, frames | Frames from the join prefix. A state cache that is not warm yet files every play frame here, so this is large before warm and small after. |
| `domains.chunks` | count, frames | Chunk frames (`map_chunk`, `unload_chunk`). |
| `domains.blocks` | count, frames | Block-mutation frames. |
| `domains.entities` | count, frames | Entity-state frames from the entity domain. |
| `domains.inventories` | count, frames | Window base and slot frames. |
| `domains.latest` | count, frames | Frames from the domain that keeps only the newest frame per name, and per selector where one name carries several (`abilities`, `held_item_slot`, `advancements`, and the rest of that set in `src/core/state-cache.js`; `game_state_change` is keyed by its reason, #1213). |
| `domains.generic` | count, frames | Frames from the generic domain, which holds the relative-move frames and the rest of what no other domain keys. A frame whose family the replay refuses is in no domain, so a family `KEYED_OPERATION_FRAMES` (`src/core/state-cache.js`) declares `live-only` or `blocked` counts in none of these rows (#1027, #1028). Each row counts the frames its domain stores. The attach stream sends the relative-move frames right after the entity domain's, in capture order, and they are still counted here. |
| `entities.replayed` | count, bodies | Distinct entity ids the attach stream gives a spawn, by `spawn_entity` or its pre-rename spelling `add_entity`. This counts bodies where `replayed` counts frames, and `players.bodies` is a subset of it. |
| `entities.withoutSpawn` | count, frames | `entity_metadata` frames the snapshot held for an entity id with no spawn earlier in the same attach stream, which the replay **withheld** (#1204). **Non-zero is #213's defect, measured**: a body the stream never spawned, at the join it is still visible at. No client is told about one, because the replay drops a body frame whose body it never creates. A spawn in the join prefix counts, so a pre-warm attach is not reported as every body missing one. A metadata frame whose decoded `entityId` is absent cannot be attributed and is not counted. |
| `players.info` | count, identities | Distinct player identities the `player_info` frames leave listed: the tab list this client is told about. A frame that unlists one removes it, and an update that carries neither `add_player` nor `update_listed` cannot list one on its own. |
| `players.bodies` | count, bodies | Distinct spawned ids whose spawn carried a UUID that tab list names, so a body for a player the tab list lists. A body the tab list does not name is not counted, which makes `players.info` above `players.bodies` the shape the report in #218 describes. |
| `dialogs.held` | count, dialogs | Control dialogs held for a client when this attach ran. The holder keeps one at a time, so this is 0 or 1. |
| `dialogs.resent` | count, dialogs | Dialogs this attach wrote to the client: 0 or 1. Written after the attach stream, as a dialog always is. |
| `packs.held` | count, packs | Resource packs the holder kept for the play state when this attach ran. |
| `packs.resent` | count, packs | Packs this attach wrote to the client. Written after the attach stream, as a pack always is. |

The record also carries `queued` and `withheld` beside `replayed` and `refused` (#1125, #1244). Each count is one selected-channel outcome, not one frame. A frame written to one channel and withheld from another counts once in each. `queued` is a write the front leg held in the reconfiguration queue. `withheld` is a write it deliberately withheld from a channel. Neither is a hole or a refusal. `entities.withoutSpawn` above is a frame the replay synthesis left out before delivery. It is a different fact from the leg's withhold. The `domains` rows count frames the snapshot held, while `replayed` and `refused` count written and refused outcomes, so a queued, withheld or refused frame leaves the domain count above `replayed`. The core writes one `replayFrameWithheld` line with `withheld` for a withheld outcome. It writes one `replayFrameRefused` line with `outcomeReason` for a refused outcome and `error` when the write threw.

There is no `dialogs.answered`, `packs.answered`, or `packs.relayed` field. The
record is written before the client can answer anything, so all three would be 0
by construction. Those numbers live in the heartbeat's `metrics` object, which
carries the core's own counters: `controlDialogsAnswered`,
`controlDialogsAnsweredOnDetach`, `resourcePackAcks`, `resourcePacksRelayed`,
and `resourcePacksAnsweredOnDetach`.

### The spectator landing record

One `spectateView` record per landing: one body's cached play state written to one
channel because a player asked to watch it (`src/service/monoplayer.js`). A landing is
not an attach, so no attach record is written for it, and this is the record a driver
run reads to prove a spectator landed.

The replay counts say which number is which (#737, #1244). `replayed` is the cached
frames this socket took, and it means that in the attach record above too. `refused` is
every frame of the replay the leg refused, and `withheld` is a frame it deliberately
withheld from this channel, counted apart (#1125). `queued` is a frame the leg held in a
reconfiguration queue, not written yet. `frames` is what this socket wrote in all, the
synthesized position included, which `replayed` never counts. The `attach` event's
`frames` is the replay's frame list; this record's is a count.

| Field | Kind | Meaning |
| --- | --- | --- |
| `frames` | count, frames | Every replay frame this socket took, the synthesized position included. It is `replayed` plus the position when the position landed. |
| `replayed` | count, frames | The cached frames this socket took, the synthesized position excluded. It is the attach record's `replayed`, counted for one landing. |
| `queued` | count, frames | Frames the replay offered into the reconfiguration queue, not written yet. |
| `withheld` | count, frames | Frames the replay deliberately withheld from this channel (#1125), counted apart from `refused`. One `replayFrameWithheld` line names each, with `withheld`, `reason: spectate` and the channel it was written to. |
| `refused` | count, frames | Frames the replay offered and the front leg refused, or threw on (#717, #739, #820), the position included. One `replayFrameRefused` line names each, with `reason: spectate` and the channel it was written to. It carries `outcomeReason` for a refused outcome and `error` for a throw. The count the replay built is neither of these, and this record does not publish it. The landing is one pass and does not re-offer a frame it lost, for the reason the attach record gives (#738). |
| `modeFrames` | count, frames | The pair that tells the client it is watching (#259, #633). |
| `virtualFrames` | count, frames | Frames written for a virtual player on this channel, the spawn included (#635). |
| `packsOffered` | count, packs | Held packs offered to this client, which lands in play (#614). |
| `ownSkin` | label | `true` when the landing wrote an entry naming this spectator and carrying its account's skin (#618). |
| `name`, `channel`, `body`, `state`, `attached` | label | The account, the socket, the body, the session's state, and whether a driver holds the body. |

The front leg republishes the landing's counts on its own `spectated` record
(`src/legs/live-front.js`) as `frames`, `replayed`, `queued`, `withheld` and `refused`,
so a query over either record reads each name with one meaning. A landing moves none of
the heartbeat's replay counters. `framesReplayed`, `replayFramesQueued`,
`replayFramesWithheld` and `replayFramesRefused` are the attach's, and one sum over two
paths would answer neither question. The landing's own set is on its record.

## Metrics

Every sum is cumulative (`aggregationTemporality: 2`) and monotonic. A series keeps the start time it was first seen at, and each export re-sends its running total. Values for the same name and attributes are summed before export. Gauges keep the last value in the batch and carry no temporality or monotonicity fields.

| Name | Type | Attributes | Meaning |
| --- | --- | --- | --- |
| `monoplayer.frames` | sum | `direction` (`s2c`/`c2s`), `state`, `name`, `result` | One per frame the router receives: a backend frame on `s2c`, a client frame on `c2s`. `result` is `forwarded` or `dropped` on `c2s`. On `s2c` it names the policy's fate for the frame: `forwarded`, `cached`, `handled`, `blocked`, `control`, or `ignored`. `cached` is a `cache_only` frame, which the router keeps for a replay instead of relaying it live; the copy an attaching client is handed is the replay's, and `monoplayer.replay.frames` counts that one (#1137). `handled` is a `per_leg` frame: it belongs to the leg that owns it, which answers it, drops it, or rewrites it, and no client receives the backend's bytes. `state` says which phase the frame arrived in, so the two attributes are read together. `ping` is answered on the backend leg in either phase, and `keep_alive` there in play; in play `bundle_delimiter` is counted and dropped, and a `position` is answered on the backend and, when `canDeliverPlay()` (`src/service/monoplayer.js`) answers true, written to the front as the front leg's own synthesized frame under a proxy-owned `teleportId`. A configuration `keep_alive` is dropped, as the policy has no cache row for it. A real lane's backend leg answers `keep_alive` and drops `bundle_delimiter` itself before the core sees either (`src/legs/live-backend.js`), so those two rows are what the router answers on a lane that forwards them (#1149). `forwarded` is every other fate. |
| `monoplayer.attaches` | sum | `player` | Successful attach attempts. |
| `monoplayer.denials` | sum | `reason`, `phase` | Login-start denials, the ones this lane decided. `phase` is `login_start` and no other value: a login the protocol library refuses never reaches this sum, because the library ends that connection before the leg reviews it (#691, #742). The sessionserver's refusal is `monoplayer.session.refused`, and every refusal the library makes is counted by `front.libraryLoginRefused` and charted as `monoplayer.library.refused`. |
| `monoplayer.replay.frames` | sum | `player` | Frames the front leg wrote from the join replay per attach. A frame it queued, withheld, refused or threw on is not here: the heartbeat's `replayFramesQueued`, `replayFramesWithheld` and `replayFramesRefused` count those, and the attach record carries the same counts. A spectator's landing is not here (#737): its own record carries its counts, and one series over two paths would answer neither question. |
| `monoplayer.skin.frames` | sum | `player` | `player_info` skin entries written, and `player` names the player each entry names. Three kinds (#614, #618): the body's entry names the puppet and is written to every channel of the body on every pass, the driver's own entry names the driving player once per play state, and a spectator's own entry names that spectator and is written once, on its own channel, carrying the skin its account's answer carried. |
| `monoplayer.wire.rejected` | sum | none | Increase of `front.wireStats.rejected`, sampled at each heartbeat. |
| `monoplayer.preauth.refused` | sum | `reason` | Increase of `front.preAuthRefused`, sampled at each heartbeat: a front connection refused because the pre-auth window was full (#201). The only reason today is `preauth_connection_cap`, and the front leg's JSONL `preAuthRefused` line is the same refusal with the cap and the count in it. A leg's log does not go through the core, so this sum and that line are the two records of one decision. |
| `monoplayer.preauth.expired` | sum | `reason` | Increase of `front.preAuthExpired`, sampled at each heartbeat: a front connection the pre-auth deadline destroyed because it had not left the window in time (#205). The only reason today is `preauth_deadline`, and the leg's `preAuthExpired` line is the same close, one line per expiry. It is a separate sum from `preauth.refused` because the two answer different questions: a refusal means the window was full, and an expiry means a socket sat in it and never left. |
| `monoplayer.session.refused` | sum | `reason` | Increase of `front.sessionVerificationRefused`, sampled at each heartbeat: a login the sessionserver refused (#722). The reason is always `hasjoined_failed`, the attach check's own word for a `hasJoined` call that answered with an error, and the only word this series carries. That word is borrowed rather than minted: `checkVerified` is the check this lane runs, and it never produces the word, which `src/custody/attach.js` writes only on its async path with a verifier no deployed lane injects. So the word arrives here and nowhere else on this lane, and a query by `reason` alone still reads apart from the denials, whose words are their own. It is a separate sum from `monoplayer.denials` because the two are decisions by different hands: that one is a check this lane ran, and this one is taken inside `minecraft-protocol`'s login handler, on a socket the core never sees, before any call-in of this leg. The sessionserver's sentence is one of the refusals the library makes for itself (#742). This series carries that one word and no other, and the rest are `monoplayer.library.refused`; a chart that already reads this series reads that one for the others rather than adding the two together. A 204 and an unreachable sessionserver are one number here: `yggdrasil` parses the body of whatever came back, so an empty body throws and so does a failed request, and the login handler turns any error into the one sentence. |
| `monoplayer.library.refused` | sum | `reason` | Increase of `front.libraryLoginRefusedByReason`, sampled at each heartbeat: one series per word a login the protocol library refused was counted under, and the words are the ones the section below lists. Every one of those refusals is decided inside the library's own handlers, on a socket this leg never reviewed, so `monoplayer.denials` counts none of them. It repeats `monoplayer.session.refused`'s count under the word `hasjoined_failed`: that series shipped first, so it keeps its own name, its own reason and its history, and a dashboard reads one of the two rather than their sum. |
| `monoplayer.picker_picks` | sum | `server` | One pick a picker recorded, written at the click (#257). `server` is the picked row's `host:port`, which the allowed-server list bounds. The service's `pickerPickRecorded` line is the same pick as product state. |
| `monoplayer.picker_verbs` | sum | `verb`, `server` | One answer to a chosen server's own dialog (#266): `claim`, `spectate` or `disconnect`. `server` is the server the answer named, as `host:port` from the allowed-server list. The front's `pickerVerb` line is the same answer as a frame event. |
| `monoplayer.picker_claims` | sum | `outcome` | One claim click's outcome (#290), written only for a `claim` verb. `outcome` is `granted`, `repeated` or `refused`: a repeat granted a claim the holder already had, so it is its own word and not a second grant. The player, the holder and a refusal's reason go on the `pickerVerbRecorded` record and never on this series (#415); the refusal reasons are summed under `front.pickerRefusalsByReason` in the heartbeat (#417). A release is not here, because no front-leg callback reports one to the service. |
| `monoplayer.attached` | gauge | none | `1` while a client is attached. |
| `monoplayer.warm` | gauge | none | `1` when the state cache is warm. |
| `monoplayer.backend.logins` | gauge | none | Current backend login count. |
| `monoplayer.cache.frames` | gauge | none | The entries the cache domains hold, summed over `stats().sizes`. Every domain contributes frames except `entities`, which contributes the number of entities it tracks, so read this as one number for "how full is the cache", not as a frame count. |
| `monoplayer.body.frames` | gauge | `body` | One body's copy of the sum above. The served body's figure is the same number under both names, because `monoplayer.cache.frames` was charted before a lane held more than one body. |
| `monoplayer.body.chunkBytes` | gauge | `body` | The bytes one body's chunk ring holds now, the same figure its heartbeat row carries. |
| `monoplayer.body.warm` | gauge | `body` | `1` when one body's cache is warm. |

Every gauge in this table is emitted at startup and on the 30-second heartbeat. The three that name a body emit one data point per body the process holds, so a reader that wants the served body alone filters on `active` in the heartbeat row beside it.

## The heartbeat record

Every 30 seconds the service appends one `heartbeat` record to its JSONL log. It is the lane's periodic readout: the record an operator reads to see the lane as it stands, and the one that has been misread.

The `Kind` column is why this table exists, and it holds two words.

- **cumulative**: the field only grows over the life of the process. Subtract the previous heartbeat to get what happened in between. Divide the value itself by 30 s and you have a wrong rate.
- **gauge**: the value at the instant the record was written, whatever its type. It rises and falls, and it says nothing about history.

Every cumulative field counts from the start of the process except the top-level `backendFrames` object, which counts from the current backend connection.

| Field | Kind | Meaning |
| --- | --- | --- |
| `attached` | gauge | A client is attached right now. |
| `memory.heapUsed`, `.heapTotal`, `.rss`, `.external`, `.heapSizeLimit` | gauge | The process's own memory in bytes, read at each heartbeat by `sampleMemory` (`src/service/start-live.js`, #1119). The five are one reading, so a record's heap and its resident set are one instant. `heapUsed` and `external` are the memory this thread is using, `heapTotal` is what V8 committed, and `rss` is the whole resident set: it holds both of those and the code segment, the stack, and every buffer freed but not returned, so a gap between `rss` and the other three is a question about a buffer rather than about the V8 heap. `heapSizeLimit` is `v8.getHeapStatistics().heap_size_limit`: the old-space cap this process was given, which V8 takes from the cgroup when no flag names one, so it is the number that separates a lane whose cap came from the container from one that came from `--max-old-space-size`. The lane died of `Ineffective mark-compacts near heap limit` at 505-517 MB, 94 s after start, before any of these existed. No field is cumulative and none is derived: a reader subtracts one heartbeat from the next, or divides `heapUsed` by it for a rate, and `heapSizeLimit` answers on a single record what a manifest cannot. |
| `warm` | gauge | The cache is warm. A reconnect to a new target resets it, so it falls as well as rises. |
| `backendLogins` | cumulative | Backend logins this process completed. |
| `metrics.backendFrames`, `.configFrames` | cumulative | Backend frames seen, and the configuration-state share of them. |
| `metrics.framesCached`, `.framesReplayed`, `.replayFramesQueued`, `.replayFramesWithheld`, `.replayFramesRefused`, `.positionsSynthesized` | cumulative | Frames put in the cache, frames the front leg wrote from the attach replay, frames it queued, frames it withheld, frames it refused or threw on (#739, #1125, #1244), and positions invented for the join. `framesReplayed` counts only written outcomes, so a frame the leg queued, withheld or refused is in the matching counter and not there: the record's `replayed`, `queued`, `withheld` and `refused` are the same four counts for one attach. All four counters are the attach's, and a spectator's landing moves none: its record carries its own set (#737). `framesCached` climbing is not resident growth: the chunk ring is bounded, and `sizes` says what is held now. |
| `metrics.serverboundForwarded`, `.serverboundDropped`, `.serverboundNotAttached`, `.serverboundByName.*`, `.serverboundDroppedByName.*` | cumulative | Client frames relayed to the backend, refused, or dropped because no client was attached, split by frame name. |
| `metrics.clientboundBlocked`, `.clientboundBlockedByName.*`, `.clientboundUnclassified` | cumulative | Backend frames the proxy withheld from the client, split by name, and the ones it could not classify. |
| `metrics.chatBlocked`, `.chatRelayed`, `.chatSent` | cumulative | Chat frames blocked, relayed from a client, and sent by the proxy. |
| `metrics.attaches`, `.attachesConfiguring`, `.denials`, `.frontKicks` | cumulative | Attaches, attaches that landed in configuration, login denials, and clients the proxy kicked. |
| `metrics.configFramesRelayed`, `.configFramesReconfigured` | cumulative | Configuration frames relayed, and replayed after a reconfiguration. |
| `metrics.transfersFollowed`, `.transfersSeamless`, `.transfersBlocked`, `.transfersRefused` | cumulative | Transfers followed, transfers carried on the same connection, frames blocked during one, and transfers refused. |
| `metrics.reconfigurationsStarted`, `.reconfigurationsCompleted`, `.reconfigurationsRestored`, `.reconfigurationRefusals`, `.lateFramesAfterHandover` | cumulative | Reconfiguration attempts, completions, restores to the previous server, refusals, and frames that arrived after the handover. A transfer that keeps the client's connection is the same machine that restarts a client's configuration phase, so both count here (#22). |
| `metrics.noticesSent`, `.noticeFallbacks`, `.noticeGhosts`, `.brandAnnounced` | cumulative | Proxy notices written, fallbacks when the verbatim form failed on at least one channel, channels whose cleanup retry failed and left a toast advancement behind (one per failed channel), and brand announcements. |
| `metrics.skinFramesWritten`, `.skinFramesRefused` | cumulative | `player_info` skin frames written and refused (#99). |
| `metrics.virtualPlayersAnnounced`, `.virtualPlayersSpawned`, `.virtualPlayersMoved`, `.virtualPlayersDespawned`, `.virtualPlayersRefused` | cumulative | Frames written for a virtual player: a `player_info` that names one so a client will place it, the `spawn_entity` that gives it a body, an `entity_teleport` that follows it, the `entity_destroy` that ends one spawn, and the frames the leg refused (`src/core/virtual-players.js`, #635, #636). Each is counted at the delivery site and only after the leg answered that a socket took it, so a frame no socket took is in the last field and none of the others: one the leg refused, and one the proxy could not build. A refusal is the same field whether the write threw or the leg answered `false`, and the presence of `error` on the line is the separator between the two (`refused` above, #739). A `false` is the leg saying it did not take the frame, which it answers for three causes it does not separate: no socket held that channel, the client was in a state the frame does not parse in, or the proxy's own interceptor dropped it (#541). None of the three says a client was told, which is why the frame is here and in none of the fields before it (#736). `virtualPlayerRefused` names one. A frame is per channel, so one puppet watched by two spectators is two spawns: this says what clients were told, not how many players exist. The announcement is written for the players the skin path does not name, which is every channel's own player and not the puppet (#614 writes that entry), and it rides with the spawn because a client refuses a player body whose UUID it holds no entry for. The entity a spectator is told about is not in the body's state cache and not in `players.bodies` (`src/core/replay-summary.js` counts the replay), so a lane's panel row for a body with no spawn is unchanged by these. |
| `metrics.resourcePackAcks`, `.resourcePackAckFailures`, `.resourcePacksHeld`, `.resourcePacksRelayed`, `.resourcePacksResent`, `.resourcePacksOffered`, `.resourcePacksAnswered`, `.resourcePacksRemoved`, `.resourcePacksAnsweredOnDetach`, `.resourcePacksWithheld`, `.resourcePacksDropped` | cumulative | Pack handling, counted as events: acknowledgements and the acknowledgements that failed, hold events, relays, resends, offers, answers, removals, answers on detach, packs withheld, and packs the holder's bound dropped or refused (#98, #1123, #1164). `resourcePacksHeld` counts hold events, not the packs held now. `resourcePacksResent` is one held pack a write path wrote to the client it was serving: a play attach, and a `configuringReady` the front reports, which the guard may then ignore. `resourcePacksOffered` is one held pack on one channel: every pack a spectator's landing is offered, and a pack the relay could not deliver to a spectator's channel, offered to that channel in play (#614). The resend line carries `count` and the `uuids` of the packs it wrote, and an offer writes one line per pack, carrying that `uuid` and its `channel`. The two events shared one name until #1164, so a lane offering one pack to three spectators and a lane resending three packs to one client read the same number. A reader summing `resourcePacksResent` alone now sees the resends and not the offers. `docs/testing-ladder.md`'s `O47` reads the resends it asserts, and the panel draws both counters as they arrive. |
| `metrics.controlDialogsShown`, `.controlDialogsCleared`, `.controlDialogsRelayed`, `.controlDialogsHeld`, `.controlDialogsResent`, `.controlDialogsAnswered`, `.controlDialogsPuppetAnswered`, `.controlDialogsAnsweredOnDetach` | cumulative | Code-of-conduct dialogs shown, cleared, relayed, held, re-sent, answered, answered by the puppet, and answered on detach (#73). |
| `metrics.clientSettingsSent`, `.clientSettingsRewritten`, `.clientSettingsFailed` | cumulative | Client Information frames sent, rewritten, and failed. |
| `metrics.bundleDelimitersDropped`, `.nonPlayFramesIgnored` | cumulative | Bundle delimiters dropped, and non-play frames ignored. |
| `sizes.{prefix,config,chunks,blocks,entities,inventories,latest,generic}` | gauge | What each cache domain holds now. All but `inventories` count frames; `inventories` counts the window map plus its slot map, so it includes slots that a base frame will overwrite and never replay. The `cacheStats` line readiness writes until the lane is ready carries the same `sizes` object, so the boot numbers and the heartbeat numbers have one shape. |
| `chunkBytes` | gauge | Bytes the chunk ring holds now: the sum of its `buffer.length`. Before the cache is warm, chunk frames sit in the join prefix instead, so `0` here does not mean the target sent no terrain. The `backendViewDistance` line writes the same figure at backend login, before any terrain arrived, so every live record of that line has read 0. |
| `account.alias` | gauge | The puppet's account alias as resolved at startup, or `null` when the lane runs on the raw `cacheDir` override, which resolves no account. It is a string: gauge means the value at this instant, as it does for the numeric fields beside it. |
| `account.expiresAt` | gauge | Epoch milliseconds when the puppet's Minecraft (`mca`) token expires: the cache's `obtainedOn` plus `expires_in`, the same projection `node src/custody/cli.js status` prints. Read at each heartbeat, so a token refresh moves it. `null` when the custody cache does not say, which is not the same as "no expiry". |
| `front.denied`, `front.allowed`, `front.attaches` | cumulative | Login-start denials, allows, and attaches. |
| `front.pickers`, `front.pickerPicks` | cumulative | Joins a picker was served to because the lane had no backend session, and picks the picker recorded (#257). A picker join is not a denial, so `front.denied` does not count it and these two are its only counters. A join the lane then ends because it has no row to offer is counted here and under `front.pickerRefusalsByReason` as `empty_offer`: it was served, and then the picker had nothing to give it (#670). |
| `front.pickerKeepAlives` | cumulative | Keep-alives the front leg wrote to a picker client, one per interval the connection waits in the list (#1205). A picker client holds no backend and no channel, and nothing else answers its read timeout; the leg owns the socket, so the leg writes the frame. The cadence is `PICKER_KEEPALIVE_INTERVAL_MS` (`src/legs/live-front.js`), a third of the timeout the client gives up on, and `test/legs/picker-keepalive.test.js` holds it against the timeout it reads from the installed library. Each write is journaled as this leg's own frame: `channel: null`, because a picker client holds none, and `path: synth`, because no backend sent it. One record per interval per waiting client makes this the most frequent frame a picker lane journals, and the smallest one this leg writes. |
| `front.pickerServerDialogs` | cumulative | A server's own dialog written to a picker client: one per row the lane offered, and the dialog the Claim, Spectate and Disconnect verbs ride in (#266). A dialog the leg could not write is not here: it is a refusal, counted under `picker_unavailable` in the `front.pickerRefusals` row, and its `pickerServerDialogFailed` record carries what the write refused with. |
| `front.pickerVerbs` | cumulative | Verb answers this lane could act on: one click each, on Claim, Spectate or Disconnect, naming a row the offer carries (#266). A click it could not read or act on is a refusal instead, so this number and `front.pickerRefusalsByReason` are every verb answer the leg read. What the verb then did is a count of its own: a claim's three are `front.claimLandings` and its pair below, and `monoplayer.picker_claims` carries the granted, repeated and refused outcome. |
| `front.pickerClaims` | cumulative | Claims the picker granted, one per body taken (#267). The holder clicking again is one claim and not a second, so a repeat does not move this number: `monoplayer.picker_claims` carries that case as `outcome: repeated`. A release is not counted here; it is the `pickerClaimReleased` line below. |
| `front.pickerRefusals`, `front.pickerRefusalsByReason.*` | cumulative | Picker refusals: the total, and the same count keyed by the reason that refusal's own record carries (#417). A request the lane turned down and a picker it could not give are both here, which is why `picker_unavailable` and `empty_offer` sit beside `unknown_server` and `disconnect_claimed`. The client is ended by the picker's own verbs; the leg's `spectate()` seam returns the sentence to its caller, which decides whether to show it. One function writes both, so the total is the sum of the map. The keys are a closed set the code already writes, stated in `PICKER_REFUSAL_REASONS` (`src/legs/live-front.js`) and read against this row by `test/observability/telemetry-doc.test.js` in both directions, so a reason added to one side and not the other fails the gate. From a click it could not read: `unknown_id`, `malformed`, `unknown_verb`. From a click naming a server the lane does not offer: `unknown_server`. From a lane with no row to offer: `empty_offer`, and `pickerEmpty` carries it with the offer's own cause in `offerReason`, which is the parser code that names the file to repair (#372). From a dialog it could not write: `picker_unavailable`, and the failing dialog's own record carries that reason and the sentence the client was told, so a reader greps `pickerDialogFailed` or `pickerServerDialogFailed` and needs no second line to learn why (#670). From the claim (`src/core/claims.js`): `body_claimed`, `claim_held`. From the Disconnect verb, when a claim holds the body: `disconnect_claimed`. From the Spectate verb, before the body is handed over: `no_spectator_sink`, `unwatchable`, `picker_off`, `no_body`, `body_not_served`, `body_down`, `body_not_warm`. From the Spectate verb after the answer allowed it, every one of them through the one closure `landSpectator` refuses through (#435): `channel_refused`, `no_cached_configuration` (the body's configuration replay wrote no frame), `finish_failed` (the frame ending the client's phase was not written), so a Spectate that was allowed and then refused counts like one refused at the answer. From a claim the lane granted whose landing lost that same phase-end write (#708): `finish_failed`, through the same helper, because it is one write failing and the two landings share the key and this number. `pickerClaimFinishFailed` is the record that failure writes. The leg's `spectate()` seam answers `no_client` when no connection holds the name it was given, and that counts nowhere: the sentence it returns reaches no client. A reason past the cap `MAX_REFUSAL_REASONS` (`src/legs/live-front.js`) lands in `other`, and a refusal that carried no reason counts as `unknown`. This map and the service's packet-name maps count through `bumpBounded` (`src/core/bounded-counter.js`), so an empty key and the overflow bucket behave the same on either side (#438). |
| `front.pickerDisconnects`, `front.pickerDisconnectsRefused` | cumulative | Picker Disconnect verbs asked for a body: the ones that ended it, and the ones refused because a claim held it (#261). A verb that ended no body is neither, and the answer's own reason says why: a lane with no core answers `no_body_sink`. `pickerDisconnectsRefused` is the same refusals as this map's `disconnect_claimed`, counted by the same helper, so no branch moves one without the other (#616). |
| `front.claimLandings`, `.claimLanded`, `.claimRestored` | cumulative | The three counts of a granted claim's landing (#258): the landing the claim starts, the one that put the client in the body, and the one a refusal sent back to the list. `claimLandings` counts every granted claim as its landing starts, before the row's own address is read, so a row that names none is in it. `claimLanded` counts the ones whose phase-end write landed the client. `claimRestored` counts the ones it did not, which is the client reading the list again with the reason on its `pickerClaimRestored` record. The second and third do not always sum to the first: a client that left while its body dialled is in neither, and its `pickerClaimAbandoned` line is what it left. |
| `front.spectateLandings`, `.spectatorJoins` | cumulative | A spectator's two moments (#259, #269): the landing whose configuration phase the leg ended, and the client that then reached play with the core's attach answered. The Spectate verb and the leg's own `spectate()` seam are one landing path, so both land here. A landing the leg refused is in neither, and in `front.pickerRefusalsByReason` under the reason it gave. |
| `front.spectatorFramesUsed`, `.spectatorFramesDropped` | cumulative | Every serverbound frame a spectator's client sent, split (#1022): the pose frames handed to the reader that keeps the pose the proxy draws the spectator by, and the frames that went nowhere. The two partition that one stream, so a frame is in one of them and never both. The drop count keyed by frame name is `front.spectatorDroppedByName`, in the `front.clientViewWithheld` row below. A pose frame on a lane with no pose reader is a drop, and its record carries `reason: no_pose_reader`. |
| `front.spectatorSettings` | cumulative | Client Information frames a spectator's channel sent (#269): kept on that channel's own record and sent nowhere, because a spectator drives nothing, and the frame's `spectatorClientInformation` line is where the locale it said is read. The driver's own information is not counted here: it reaches the front's settings handler, and outside play the core reports it to the backend. |
| `front.channelRefused` | cumulative | A channel the leg would not open: the body already has a driver, or the connection already holds a channel (`CHANNEL_REFUSAL`, `src/core/channels.js`). The leg opens one at a landing and at its own attach, so both are counted here, and only the landing's is a picker refusal as well: it is the `channel_refused` word in `front.pickerRefusalsByReason`, and an attach has no row in that map. |
| `front.policyRefused`, `front.stateRefused`, `front.clientboundSocketClosed`, `front.clientboundMetaMissing`, `front.configFramesAfterFinish`, `front.playFramesDuringRoundOpening` | cumulative | Clientbound frames the policy refused to pass to the client, frames refused because the client's protocol state could not parse them, and frames refused because the socket could take no bytes (#820). The third is one count for both write paths, and its `clientboundSocketClosed` record carries the reason that refused the frame: a connection the library gave up on, a socket the lane destroyed itself, or a stream that ended under a socket that is still there. `clientboundMetaMissing` is the raw path's own refusal: `writeRaw` takes the `meta` that names the frame (#1151), so a write that names no state or no frame is refused there and never written, and its `clientboundMetaMissing` record carries whichever of the two fields the write gave and null for the one it did not. `configFramesAfterFinish` is the round's first half: a configuration frame the library wrote after the phase's finish, which the client reads in play (#541). `playFramesDuringRoundOpening` is its mirror (#969): a play-state frame the library wrote between `start_configuration` and the client's acknowledgment, which the client reads in configuration, because it flips its table when it parses that frame and the leg learns of the flip only when the answer arrives. Both carry their own record naming the frame and its state. Both rules are asked by both write paths (#599, #602): a frame the library writes and a frame `writeRawTo` carries are refused alike, and the configuration frames of an open round are the one set that waits instead, flushed when the client answers. |
| `front.clientViewWithheld`, `.spectatorModeWithheld`, `.spectatorScreenWithheld`, `.clientWithheldByName`, `.spectatorDroppedByName` | cumulative | Frames the front leg withheld from a channel, and the reasons it gave (#1040, #1143). `clientViewWithheld` is a chunk which fell outside the square its client was last told to keep; `spectatorModeWithheld` is the body's own game mode and abilities, which are the driver's and were refused to a spectator; `spectatorScreenWithheld` is a screen a spectator cannot answer. `clientWithheldByName` is the same frames as one bucket per name, counted through `bumpBounded` under `MAX_FRAME_NAMES`; `spectatorDroppedByName` is a spectator's own serverbound frames the leg dropped instead of relaying, from the ones it can answer to `teleport_confirm`, whose absence a run could not see (#259). **None of the five says which channel lost a frame.** The journal's `f2c` record does, one per withheld frame, with the frame's name and the reason; these are the lane totals a heartbeat can carry with no journal at all. The leg's own table is `WITHHELD_REASONS` (`src/legs/live-front.js`), and `test/observability/telemetry-doc.test.js` reads every counter in it against this row, so a fourth reason fails the gate. |
| `front.reconfigurations`, `front.reconfigured` | cumulative | Reconfiguration attempts and completions. |
| `front.reconfigurationFramesQueued`, `front.reconfigurationFramesFlushed`, `front.reconfigurationFramesDropped` | cumulative | Configuration frames queued while a round waited for its acknowledgment, queued attempts settled written when flushed, and queued attempts settled not written by overflow, disposal or a refused flush. Every queued attempt settles exactly once. Once every pending attempt has settled, flushed plus dropped equals queued for one lane; while attempts are still pending, flushed plus dropped is smaller. |
| `front.preAuthRefused` | cumulative | Connections refused because the pre-auth window was full. |
| `front.preAuthExpired` | cumulative | Connections the pre-auth deadline destroyed. |
| `front.preAuthInWindow` | gauge | The one gauge in that group: connections accepted and not yet past the attach whitelist. |
| `front.sessionVerificationRefused` | cumulative | Logins the sessionserver refused (#722), which is the `hasjoined_failed` subset of `front.libraryLoginRefused` below: the subset moves only when the total does, and the total moves for seven other words without it. It is not `front.denied`, because no review ran for the client, and it is not the pre-auth window's `refused`: the cap turned nothing away, the connection was admitted, and it left the window when the library ended it, so the window's `refused` and `expired` do not move. The leg's `libraryLoginRefused` line carries this refusal too, with `reason`, the sentence the client was told as `text`, and `refused`, which is the library-wide running total and not this subset's. |
| `front.libraryLoginRefused`, `front.libraryLoginRefusedByReason.*` | cumulative | Logins the protocol library refused (#742): the total, and the same count keyed by the word each refusal is recorded under, one of the words the section below lists. Every one of them is decided inside `minecraft-protocol`'s own handlers — its login handler for the six, its handshake for the two it builds — and ends the connection before this leg reviews the client, so neither `front.denied` nor the window's `refused` and `expired` moves for one. The word is a closed set `LIBRARY_LOGIN_REFUSALS` (`src/legs/live-front.js`) holds, counted through `bumpBounded` under this map's own cap, the rule the picker's refusals use. `test/legs/library-login-refusals.test.js` reads that set back out of the installed library's login and handshake handlers, so a fork bump that adds or renames a sentence fails the gate. |
| `wire.checked`, `wire.rejected`, `wire.byState.*` | cumulative | Frames the wire checker inspected, the ones it rejected, and the split by protocol state. |
| `wire.lastFailure` | gauge | The most recent rejection, or `null`. |
| `backendFrames.frames`, `.swallowed`, `.bundledFramesRelayed`, `.bundledDelimiters`, `.names.*` | cumulative | The backend forwarder's frame counts and its per-`state/name` totals, for one connection. It restarts at 0 on each reconnect, so a difference across one is not a rate. It is `null` until the first connection of the process, and it keeps the last connection's figures after that connection closes. |
| `telemetry.requests`, `.retries`, `.failures` | cumulative | OTLP posts attempted, retried, and failed. |
| `telemetry.logs.{accepted,sent,dropped,batches}`, `telemetry.metrics.{accepted,sent,dropped,batches}` | cumulative | Export counts, per signal. |
| `telemetry.logs.queued` | gauge | Log records buffered for the next flush. |
| `telemetry.metrics.queued` | cumulative | **The number of distinct telemetry series**, not a queue depth. It is `pending.size`, one entry per kind, name, and attribute set. Nothing ever removes a series, so it only grows, and the difference between two heartbeats is the series that appeared. |
| `telemetry.lastError` | gauge | The most recent export error, or `null`. |
| `telemetry.enabled` | gauge | Whether telemetry is on. It never changes after startup. |
| `journal.frames`, `.events`, `.bytes` | cumulative | Frame records and event records written, and bytes appended. A frame record counts once per record, so a frame the front leg wrote into two channels is two (#1143). `bytes` is written, never the volume's footprint. |
| `journal.pruned`, `.prunedBytes`, `.sealed` | cumulative | Files and bytes retention removed, and shards sealed. A seal happens when the hour turns, when the next record would pass `MONOPLAYER_JOURNAL_MAX_BYTES`, and at close. |
| `journal.skipped`, `.dropped`, `.truncated`, `.errors` | cumulative | Frames the skip and secret name lists left out, frames the name policy dropped (the entity stream), frames cut down to a header because they passed 8192 bytes (counted whether or not the write lands), and failures in the journal's own file work: opening a shard, sealing, pruning, or writing. A record is what is counted, so the entity stream moves `.dropped` once for the backend's frame and once for each channel it was written to (#1143). `.errors` also counts a channel record handed no `path`, or both a `path` and a `withheld`: that record is not written, because a record that does not say where its bytes came from, or that says a frame both went out and did not, is the inference #1143 replaced. A directory the process could not create reports `disabledReason` and counts nothing here, so `errors: 1` does not mean a record was lost. |
| `journal.dirBytes` | gauge | The footprint of the journal's own files, measured at this heartbeat. It leaves out other names in the directory, and it is `null` when the listing throws. |
| `journal.enabled`, `.disabledReason`, `.dir` | gauge | Whether the journal is on, why it is off, and its directory. A write that hits a full volume turns `enabled` to `false` and sets `disabledReason` mid-run. |
| `journal.file` | gauge | The shard written most recently. The directory can hold one more shard per kind beside it, and a seal moves this to the next one. |
| `journal.freeBytes`, `.requiredBytes` | gauge | Present only on a journal disabled before its first write: the bytes free on the volume and the budget it needed. Both are `null` when the reason was not a full volume. A journal that stops mid-run for a full volume sets `disabledReason` and carries neither field. |

### The per-body and per-channel groups

The `bodies` and `channels` objects are the measurements a cap is decided from
(#415). `bodies` holds one row per body the process has a cache for (#260), and
`channels` one row per channel the front leg holds open (#269). Every field is read at the heartbeat, so every
one of them is a value at one instant; the ones that only grow carry `cumulative`
in the `Kind` column and say so there. These two tables use a third word, `label`,
for the fields that name something rather than count it. The heartbeat table above
keeps the two the section is built on.

The registry holds caches, not stages. A body's row therefore says what its cache
holds and whether it is the body the session serves. A stage per body would need a
session per body, and this process serves one at a time (`src/core/body-caches.js`),
so the top-level `warm` and `attached` describe the served body only.

| Field | Kind | Meaning |
| --- | --- | --- |
| `bodies[].body` | label | The body's server slug, the name a claim uses and the `body` attribute of the three `monoplayer.body.*` gauges. The allowed-server list is what bounds how many rows there are, so this is a bounded attribute and a channel is not. |
| `bodies[].active` | gauge | This body is the one the session serves: the body whose cache `core.cache` returns. Exactly one row carries `true`. |
| `bodies[].warm` | gauge | This body's cache is warm. |
| `bodies[].frames` | gauge | The entries this body's cache holds now, summed over its `stats().sizes` the way `monoplayer.cache.frames` sums the served body's. |
| `bodies[].chunkBytes` | gauge | The bytes this body's chunk ring holds now. Before the cache is warm the chunk frames sit in the join prefix, so `0` here does not mean the body sent no terrain. |
| `bodies[].framesCached` | cumulative | Frames this body's cache kept, from the cache's own counter. It starts at 0 when the cache is created, which is the first time the process serves that body. |
| `bodies[].framesDropped` | cumulative | Frames this body's cache discarded instead of keeping. Every frame the cache was offered falls in one of these two, so their sum is what that body's cache saw. |
| `bodies[].claimMs` | gauge | How long the claim on this body has been held: now minus the moment the picker recorded it. **Absent when no claim stands.** A body nobody claimed has no claim age, and a `null` would make "every body with a claim age" a query that returns the ones without (#263 D2). |

| Field | Kind | Meaning |
| --- | --- | --- |
| `channels[].channel` | label | The channel's id, which is the holder id the front leg gave that connection. |
| `channels[].body` | label | The body this channel was delivered. **Absent** for a connection the lane admitted without a claim, which is the lane's own body, and a claim on that body is recorded against its slug, so the two rows never join on this field. |
| `channels[].role` | label | `driver` or `spectator`. One body carries one driver (src/core/channels.js). |
| `channels[].viewX`, `channels[].viewZ`, `channels[].viewRadius` | gauge | The square of chunks this channel's client was last told to keep: the centre's chunk coordinates and the radius, which is the view distance the client was told. One part arrives in each frame that states it, so each is `null` until that frame reached the socket: a client the lane told a radius and refused a centre reads `viewRadius: 4` with both coordinates `null`. **The nulls are a state and not a missing field.** A channel whose declaration the socket refused withholds no chunk, because a square missing a part cannot place a frame, and that silence is the third argument of #1040: these fields are what say whether a chunk the leg withheld fell outside a square the client held. The count itself is the leg's, `front.clientViewWithheld`, and it is one number for the whole lane, so the two are read together at one heartbeat rather than joined. Which channel a withhold fell on is not a count on this row: the journal holds one record per withheld frame, naming the channel, the frame and the reason (#1143), and the lane total is what a lane with no journal has. The record holds the square (`src/core/channels.js`, `noteView`) and the leg judges the next chunk by it (`src/legs/live-front.js`, `bodyFrameWithheld`), so the two cannot disagree about a square there is one of. |
| `channels[].ageMs` | gauge | How long this channel has been open: now minus the moment the front opened it. A driver's channel opens at its landing, after the claim, so this is not the claim's age: `claimMs` is. Absent when the leg stamped no open. |
| `channels[].frames` | cumulative | Frames written to this channel since it opened. |
| `channels[].play`, `channels[].configuration` | cumulative | The same count split by the protocol state each frame was written in. Their sum is `frames`. |
| `channels[].bytes` | cumulative | The bytes those frames took, counted where the frame is written (`src/core/channels.js`, `noteDelivery`). It is the length of every frame the leg held a buffer for: the body stream, its replay, and the cached configuration. **It leaves out the frames the leg writes as a packet object**, because the library serializes those and the leg holds no buffer to measure. Those are the synthesized position, the skin and a notice, at most one of each per connection; `game_state_change` and `abilities`, which the core writes to a spectator's channel when it lands; and a virtual player's spawn, moves and despawn (`src/core/virtual-players.js`, #635), which arrive at the rate of one move per coalescing window while the body moves. A spectator's row is therefore short by those two plus every virtual-player frame it was sent, and no row is short by anything else. The frame count beside it is not short: a packet-object write is counted where it is written. |
| `channels[].replays` | cumulative | Replays this channel was handed. A channel holds one at most, so this is 0 or 1. |
| `channels[].spectators` | gauge | The spectator channels on this body, this channel included when it is one. |
| `channels[].claimMs` | gauge | How long the claim on this channel's body has been held: now minus the moment the picker recorded it. **Absent** on a spectator's row: a spectator holds no claim, so there is no age to report, and a zero would read as one held for no time. |

The channel rows are also written to the packet journal, as one `channels` event per
heartbeat: `open` is how many channels the record holds, and `channels` is the rows
above at that instant. A record on a leg's edge names the body it crossed and no channel,
so this event is the journal's only periodic record of what each connection was sent:
counts, once per heartbeat, and never which frame. The journal's `f2c` records are where
one frame and one connection meet, and until #1143 this sentence said this event was the
journal's only record of which connection was sent what — which is what made the gap it
left look covered.

A key is written where the thing it names exists, and left out where it does not:
`body`, `ageMs` and `claimMs` are the three that can be absent (#263 D2).
`channel` and `role` are always written, because a row is always a channel with a
role. The rest are counts, and a count of nothing is `0`.

`viewX`, `viewZ` and `viewRadius` are written always, and each can be `null`. That is not D2 broken:
the square a client keeps exists from the moment its channel opens, and what is absent
is a part of it. A square with no centre is a fact about that client — it withholds
nothing — and a key left out would make it the same question as a record from before
squares were recorded.

Two measurements #415 names are not carried here. Per-body reconnects with a reason
needs `src/core/session.js`, which drops the reason before the caller that dials
sees it. A per-body frame-out total was refused on purpose (#415): a counter beside
the three write sites could total a body, but the total a cap needs is what a body
*outlived*, and a channel that closed takes its delivered count with it. That sum
would be short by an amount nothing can name, so the channels group is the honest
form of the number instead.

The four the front leg took (#417) are not rows here, and each is written where the
thing it measures exists.

A channel's bytes are on its own row above. The dialog's size and the time from
login to a pick are on the records of the connection they belong to, because a
picker client holds no channel until its claim or its Spectate lands, so it has no
row in this group. The `pickerDialog` line carries `bytes`, the encoded frame the
join was shown, measured from the one encode that also wrote it. The `pickerPick`
line carries `loginToPickMs`: the time from that connection's login to its pick. A
join on a player name could not say that, because two picker connections of one
account read the picker at once. The refusals are the one lane-wide number of the
four: a map by reason under `front` in the heartbeat table above, where every front
counter lives.

The heartbeat also carries the front leg's own counters under `front`, which
the core cannot hold because the core never sees a socket. Abbreviated to the
six an operator watches:

```json
{"event":"heartbeat","front":{"denied":0,"allowed":1,"attaches":1,"preAuthRefused":3,"preAuthExpired":0,"preAuthInWindow":0}}
```

`preAuthInWindow` is the window as it stands at the heartbeat: the connections
accepted and not yet past the attach whitelist. A refused connection closes its
socket before that, so it never shows up in the count.

`preAuthExpired` counts the connections the deadline destroyed (#205). It is a
different number from `preAuthRefused`: a refused connection never entered the
window, and an expired one entered it and did not leave. Every expiry writes its
own `preAuthExpired` line, because the window admits at most
`preAuth.maxConnections` connections at once and so cannot produce more lines
than that in one deadline period.

A third kind of front refusal is in the heartbeat and in neither of those two numbers. The protocol library refuses a login itself, for reasons of its own, and it ends the connection before this leg reviews the client, so no denial and no expiry of the window's is written for one. `front.libraryLoginRefused` is their total and `front.libraryLoginRefusedByReason` splits it. Two sums carry them: `monoplayer.session.refused` for the sessionserver's sentence alone, whose counter is `front.sessionVerificationRefused`, and `monoplayer.library.refused` for the map, one series per word.

Neither cap is in the heartbeat. The `preAuthRefused` line carries `reason`,
`maxConnections`, `inWindow`, and `refused`; the `preAuthExpired` line carries
`reason`, `deadlineMs`, and `expired`. Those two lines are the only place the
window's size and deadline are stated, and the panel shows each with the
timestamp of the last line that stated it.

### The library's login refusals

The library ends a connection with one sentence of its own, and that sentence is the
whole of what reaches this leg: no hook of this leg ran for that client, so there is no
code to read instead of it. `LIBRARY_LOGIN_REFUSALS` (`src/legs/live-front.js`) is the
one place a sentence becomes a word, and `libraryLoginRefused` is the one line each
refusal writes.

| Word | The library's sentence | What happened |
| --- | --- | --- |
| `hasjoined_failed` | `Failed to verify username!` | The sessionserver refused the session, or could not be reached at all. #722's own count, and the one sum above. |
| `invalid_public_key_signature` | `multiplayer.disconnect.invalid_public_key_signature` | The client's profile key is expired, or its signature does not verify under Mojang's. |
| `missing_public_key` | `multiplayer.disconnect.missing_public_key` | The client sent no profile key at a point where the server asked for one. |
| `invalid_public_key` | `multiplayer.disconnect.invalid_public_key` | The client's profile key is not a key this server can read. |
| `did_not_encrypt_verify_token_properly` | `DidNotEncryptVerifyTokenProperly` | The encryption answer did not decrypt, or carried the wrong verify token. |
| `login_timeout` | `LoginTimeout` | No login start arrived inside the library's own kick timeout, so the library ended the connection. Its kick and this leg's pre-auth deadline bound one silence, and one silence writes one of the two. |
| `protocol_version_mismatch` | `Wrong protocol version, expected: ` | The client's handshake named a protocol version the lane does not speak, so it was refused before it could send a login start. The sentence carries both numbers, and the line's `text` carries them too. |
| `protocol_version_unsupported` | `Protocol version ` | The same, for a lane that lets a client choose its version (`version: false`): that sentence names one number and says the data for it is missing. No lane this repo deploys reaches it. |

A sentence the table does not carry writes nothing, and the two that matter are
deliberately absent. `socketClosed` is the library's own word for a peer that went away,
and it refused nothing. A front error's `front_error: ...` sentence is this leg's, and it
has its `frontError` record and no count.

The record carries the sentence as `text` and no field that could hold a secret: every
sentence is the library's own text, written for the client to read — a literal in its
source, or one of the two composed rows above with the protocol numbers it compared
appended — and the translate payload the library passes beside it never reaches the leg.

Four of the words are the library's set rather than this lane's traffic. The three
`public_key` rows need a login start that carries a signature field, and no protocol
version this repo serves has one. `protocol_version_unsupported` needs a lane that lets a
client choose its version, which no lane here does. They stay because a version that
brings the field back must not need this table edited before it is recorded, and because
the guard below is what says the table is the library's.

One silence writes one number. The library's kick and this leg's pre-auth deadline bound
the same silence, the library's timer is armed first, and this leg's deadline yields to a
connection the library already refused: a silent socket is `login_timeout` or
`front.preAuthExpired`, never both.

`test/legs/library-login-refusals.test.js` reads `client.end('...')` and `raise('...')` out
of the installed `src/server/login.js` and `src/server/handshake.js`, tells the whole
sentences from the composed ones, and fails when either side of the table disagrees with
them, or when a row here names a word the leg does not count.

### The start and dial records

Three kinds of record say where the lane is dialled and who it lets in, and none is
a heartbeat.

| Record | Field | Kind | Meaning |
| --- | --- | --- | --- |
| `startLive` | `version`, `front`, `backend` | label | The service version, the address the front bound, and the backend the lane starts on, which is the backend the config document asks for (#331). It is written before the first dial. Each address is a `host:port` string, written as the picker names a row: a host holding a colon keeps its brackets, `[2001:db8::1]:25565`, so the host and the port split back (#815). |
| `startLive` | `whitelistCount` | count | Entries in the attach whitelist at startup. Its entries are in `whitelistEntries`, and that list is the count's own length. |
| `startLive` | `whitelistEntries` | list | One object per entry: `uuid`, and `refusalReason`, which is null when nothing about the uuid's shape stops a session answering and is the sentence why none can when it cannot (#705). Null is not a promise that a login will succeed: only a login tells a uuid nobody owns apart from a real entry. The startup list holds uuids and no names, so this record asks the half of the rule that reads the uuid alone; `uuidRefusalReason` in `src/custody/util.js` owns both halves, and the panel's answer asks the whole one. |
| `startLive` | `control.whitelistReload` | boolean | Whether the attach whitelist is re-read at each login, because the lane named its file (#229, #264). |
| `startLive` | `control.allowedServers` | object | The allowed-server key (#262) as this lane read it at startup. It carries `file` and `seed`, the two paths the config names, and `source`, which of them answered, or `none`. It carries `count` and `servers` too, whose row follows. The picker reads the file again at each offer (#265), so this is the read at start, not the list a join is offered now. The log line and the journal event carry the same block. |
| `startLive` | `control.allowedServers.servers` | list | One address per server the lane offers, in the file's order, and `count` is this list's length (#746). An address is written as the picker names a row: `host:port`, and a bracketed IPv6 address keeps its brackets. Nothing on this path holds a name to print, and whether a server answers is not asked. |
| `start` | `whitelist` | list | The core's copy of the same whitelist, one UUID per entry. Its length is `whitelistCount`. |
| `backendReconnect`, `backendReconnectFailed` | `target` | label | The `host:port` a reconnect dialled, spelled by the one rule for an address (`src/core/picker.js`): a host holding a colon keeps its brackets (#815, #889). The service and the offline rung write this record with the same field, and both spell it by that rule. `backendReconnect` is a dial that connected, and `backendReconnectFailed` one that did not, with `error` and no `warm`. |
| `backendReconnect`, `backendReconnectFailed` | `delayMs`, `attempt`, `backendLogins`, `followed`, `warm`, `state` | count, boolean, label | The delay before the dial, its attempt number, the logins the session completed, whether a followed transfer landed, whether the cache came back warm, and the session's state after it. |

The panel reads them to name the effective backend, the configured one, and the
whitelist's size. It shows `startLive.backend` twice: as the configured target
always, and as the effective one until a reconnect moves that. Those are two
questions that one record field answers, because the lane starts on the backend
its config document names (#331). A 400-line log tail usually predates a pod's
start, so a start record is absent from a tail more often than not.

A picker join writes its own records, and they are the whole story of one
client that never reached a backend (#257): `pickerServed` (the recording's frame
count and the number of servers offered), `pickerDialog` (the server action ids the
client was given, and `bytes`, the encoded dialog frame it was shown, absent when
the frame was never built), `pickerPick` (the id the client answered, the server it
maps to, whether that server was on the list, and `loginToPickMs`, that
connection's own time from its login to its pick, absent when the leg stamped no
login), and `pickerPickRecorded` from the service, which is the pick as product
state rather than as a frame. A client that leaves by either dialog's exit writes
`pickerQuit` (the id the click carried), ends under `picker_quit`, and counts no
refusal: leaving is not a refusal. A picker that collapses on the way writes
`pickerEmpty`, `pickerDialogFailed`, `pickerServerDialogFailed`, or
`pickerPickIgnored`. The first three end the client with a configuration
`disconnect` the log names. `pickerPickIgnored` keeps the dialog on screen instead,
because a click the lane could not read costs the client nothing (#257), so it ends
nobody. The first three are refusals the leg counts, so their own lines carry the
reason the map is keyed by and the sentence the client was told: the call that counts
a refusal writes the record, and a site cannot count one without it (#670).
`pickerEmpty`'s `reason` is `empty_offer`, and the offer's own cause, the parser
code an operator repairs the list from, rides beside it as `offerReason` (#315, #372).
`pickerKeepAliveFailed` is the codec's, not a refusal: it says the frame that keeps a
waiting client connected could not be built, and the loop that wrote it retires (#1205).
`front.pickerKeepAlives` is the counter beside it, and the frame itself is the journal's.

A claim is the front leg's record of one click taking one body (#267).
`pickerClaim` and `pickerClaimRefused` carry the
connection's identity and the body the click named, plus the claim report:
`granted`, `repeated`, `reason`, and `claimedBy`, the player the claim names: the
driver who stands in the way on a refusal, and the claimant on a grant. A
refusal adds the `text` the client is sent,
and its `reason` is `body_claimed` when another connection holds the body and
`claim_held` when this connection already holds one.
`pickerClaimReleased` is written when a claim ends, and it says who claimed the
body. Two occasions write it. A connection that ends releases the claim it held, and
its `reason` is why the connection ended. A landing the lane had no free body for
releases it while the connection is still open, because the claim dialled nothing and
holds nothing: that `reason` is `landing_refused`, and the refusal's own word rides
beside it in `refusal` (#1015). It carries no claim report, because a release grants
nothing.

A transfer that takes the body to another server with no driver and no watcher left in
it releases the claim too. That release has no connection to name, so it is the
service's line, `claimReleased`: `body`, `on` the address the body is on now, and
`claimedBy` the player whose hold ended (#1015). It is not a `pickerClaimReleased`,
because no connection asked for it.

`pickerClaimRestored` carries `on` beside `reason`: the address the lane's own body is
on when the reason is a lane limit, and null otherwise, so the title the client reads
and the record an operator reads name the same machine (#1015).

A granted claim whose phase-end
write threw writes `pickerClaimFinishFailed` instead of `pickerClaimLanded`: the
`error` the write threw, then the `reason` this page's refusal map is keyed by
(`finish_failed`) and the `text` the client was told, since the call that composed
that sentence counted it (#708, #670). A claim whose dial or its configuration failed
instead is not this line: it writes `pickerClaimRestored` and the client is offered
the list again.
`pickerClaimLanding` is the dial itself: `body`, then `server`, the row's name, and
`target`, the address the leg dialled. Both are the one spelling
(`src/core/picker.js`, `addressName`), so an IPv6 host keeps its brackets in both and
the record cannot disagree with itself (#815, #889).

The picker's Disconnect verb writes one of two lines. A body a claim holds refuses it:
`pickerDisconnectRefused` carries the reason `disconnect_claimed`, the driver the
sentence names, the claim's holder, and the `text` the client is sent. A body nobody
holds is asked to end instead: `pickerDisconnect` carries whether the body ended, the
reason the answer gave, and the state it ended in, and the client is shown the list again.

The service writes `pickerVerbRecorded` for each answer that names a server the
lane offers. An answer naming any other server is ended as `pickerVerbRefused`
before the service is told, so it has no service record. For a claim the record
carries a `claim` object beside the verb, the server, the slug, the id and the
player: the front's own report, `granted`, `repeated`, `reason` and
`claimedBy`, each written whether or not it has a value, so an absent holder
reads as `null` and never as a missing key. That object is what
`monoplayer.picker_claims` counts, and a verb that is not a claim carries no
`claim` key, because no claim was recorded.

### The picker end record

One `configurationEnded` line is written for every picker client the front leg ends. Its
fields are `reason` and `username`, which is `null` when the client never gave one, beside
the identity keys the sinks stamp. A picker client holds no channel until its claim or its
Spectate lands, so most of these lines carry `account` and no `channel`. A claim or a
Spectate landing whose phase-end write threw carries both. A `disconnect` the leg could not
write is reported beside the end line: `configurationDisconnectFailed` carries the same
`reason` and the `error` the write threw, and the client is ended either way. No heartbeat
carries this record: the front leg writes it, so it is read from the JSONL log.

That `reason` is the end phase's own word, and not the key of the refusal map. The two
vocabularies name one client from two sides, and they rarely spell the same word:

- For "why was this client ended", read `configurationEnded` and its `reason`.
  "One command per question" prints the command, and says which source holds it.
- For "what did the refusal map count", read `front.pickerRefusalsByReason` in the
  heartbeat, and the refusal's own line: `pickerEmpty`, `pickerDialogFailed`,
  `pickerServerDialogFailed`, `pickerVerbRefused`, `pickerPickRefused`,
  `pickerClaimRefused`, `pickerDisconnectRefused`, `pickerClaimFinishFailed`, or
  `spectateRefused`. Every one of those carries the word the map is keyed by.

A lane with no rows to offer ends `picker_empty` and counts `empty_offer`. A claim
landing that lost its phase-end write ends `claim_failed`, a Spectate landing that lost
the same write ends `spectate_refused`, and both count the one key `finish_failed`. Where
the two words differ, a line that answers one question does not answer the other. One
word is the same on both sides: a dialog the leg could not write ends
`picker_unavailable`, and the map counts it under `picker_unavailable`.

Ten words and one pattern reach that `reason`, and `src/legs/live-front.js` mints every
one of them. No library word reaches this field: an unfamiliar string here is this repo's
own, and a `grep` of `src/` finds the site that wrote it, except for the one pattern,
whose site `grep '_unbuilt' src/legs/live-front.js` finds. The set is closed, and
`test/observability/telemetry-doc.test.js` reads it against this table in both directions
(#709).

| Word | What wrote it | Branched on |
| --- | --- | --- |
| `picker_empty` | The lane's offer held no rows, so there was no dialog to show (`pickerEmpty`). | no |
| `picker_unavailable` | The leg could not write the picker's dialog or a server's dialog (`pickerDialogFailed`, `pickerServerDialogFailed`). | no |
| `picker_refused` | A click the picker board could not read, under `unknown_id`, `malformed` or `unknown_verb` (`pickerVerbRefused`). | no |
| `picker_quit` | The client clicked the exit action of the picker's list or of a server's own dialog, and the lane ended the connection (`pickerQuit`). | no |
| `pick_refused` | A pick naming a server the offer does not carry (`pickerPickRefused`). | no |
| `verb_refused` | A verb naming a server the offer does not carry (`pickerVerbRefused`). | no |
| `disconnect_refused` | A Disconnect verb on a body a claim holds (`pickerDisconnectRefused`). | no |
| `claim_refused` | A claim another connection holds, or a second claim on this one (`pickerClaimRefused`). | no |
| `spectate_refused` | The Spectate landing refused to land the client: the answer declined, the channel would not open, the body had no cached configuration, or the phase-end write threw (`spectateRefused`). | `src/ladder/loopback.js` |
| `claim_failed` | A granted claim whose `finish_configuration` write threw (`pickerClaimFinishFailed`). | no |
| `verb_<verb>_unbuilt` | A verb in `PICK_VERBS` with no branch in `handlePickerVerb`. | no |

Only one of the eleven is an interface. `src/ladder/loopback.js` filters `configurationEnded`
on `spectate_refused`, so renaming that word moves the loopback's evidence with it. The
other ten are the record of a decision no branch reads, so renaming one costs an edit to
this table and to the tests that pin the word, and nothing in `src/`.

`verb_<verb>_unbuilt` is the one pattern: `<verb>` is a member of `PICK_VERBS` (`claim`,
`spectate`, `disconnect`), and no client reaches it, because the board answers
`unknown_verb` for a verb it does not carry before the branch that writes it runs.

## Packet journal

The journal keeps 48 hours of the frames a diagnosis reads: the frames that answer player visibility, transfers, dialogs, resource packs, wire drops, and chat. It is not a replay log. It drops the entity stream and keeps terrain length-only, because at 441 frames a second a record of everything is 11 GB a day and almost none of it is read (#217).

The directory holds one shard per hour and frame kind:

| Name | Holds |
| --- | --- |
| `journal-<YYYY-MM-DDTHH>-frames-<pid>[-<n>].ndjson` | Frames with a body: the frames a diagnosis reads. |
| `journal-<YYYY-MM-DDTHH>-bulk-<pid>[-<n>].ndjson` | Terrain, length only. |
| `journal-<YYYY-MM-DDTHH>-events-<pid>[-<n>].ndjson` | Lifecycle events, and the heartbeat's periodic ones. |
| `<same>.ndjson.gz` | The same shard, sealed and gzipped. |
| `<same>.manifest.json` | What the sealed shard holds. |

The hour is UTC and comes from each record's own `t`, so a shard never holds two hours however long the process idles. `-n` appears only when one hour and kind needed more than one shard.

A shard is written plain, with `fs.writeSync`, one record at a time. It seals when its hour turns, when the next record would pass `MONOPLAYER_JOURNAL_MAX_BYTES`, or at close. Sealing gzips the shard to `<same>.ndjson.gz`, writes its manifest, and then removes the plain file. A crash mid-seal leaves the plain shard, which the reader reads. A journal stopped by a full volume leaves its last shard plain for the same reason.

Each line is one JSON record.

A frame record:

```json
{"t":1762560000123,"dir":"s2c","state":"play","name":"player_info","len":412,"account":"glowsquidye","body":"paper_25565","b64":"..."}
```

- `t` is epoch milliseconds.
- `dir` is the direction the frame crossed. `s2c` is what the backend leg received, `c2s` what the front leg received, and `f2c` what the front leg wrote into a channel or withheld from one.
- `state` is the protocol state the frame belongs to.
- `len` is the raw byte length. **A record for a frame whose writer holds no bytes has no `len`**, which is a `f2c` record written as a packet object: the library serializes that object and the leg holds no buffer to measure. That is a different fact from a length of `0`, which is a frame that carried no bytes.
- `account` is the lane's account, the same identifier every log record carries.
- `body` is the body this frame crossed. A record on a leg's edge names no channel: one body's stream reaches every channel on it, so the channel would be a fan-out rather than a fact. A `f2c` record is that fan-out, one channel at a time.
- `b64` is the raw frame bytes, base64-encoded.

A `f2c` record adds three fields, and the section below is theirs:

| Field | Meaning |
| --- | --- |
| `channel` | The channel the frame went to, or `null` when the connection holds none yet. Always written. |
| `path` | `relay`, `replay` or `synth`: which path wrote the frame. Never written on a withhold. |
| `withheld` | The reason the leg denied the frame to that channel instead of writing it: `mode`, `screen` or `view_range`. |

Two flags replace `b64`:

| Flag | Meaning |
| --- | --- |
| `"lengthOnly":true` | The name policy never keeps this body, whatever its size; or the record is a `relay`, whose bytes the `s2c` record for that frame already holds. |
| `"truncated":true` | The frame passed 8192 bytes, so only the header was kept. |

A length-only record:

```json
{"t":1762560000123,"dir":"s2c","state":"play","name":"map_chunk","len":51493,"lengthOnly":true}
```

### The frames the proxy wrote to a client

A record for every frame the front leg's two write funnels put into a channel, and one for
every frame the leg withheld from a channel (#1143). Until this existed the journal held what
the backend sent and what a client sent, so the one stream a stuck screen turns on — what the
client was actually handed — was argued from the source rather than read.

```json
{"t":1762560000123,"dir":"f2c","state":"play","name":"block_change","len":10,"account":"glowsquidye","body":"paper_25565","channel":"holder-3","path":"relay","lengthOnly":true}
{"t":1762560000124,"dir":"f2c","state":"play","name":"map_chunk","len":18,"account":"glowsquidye","body":"paper_25565","channel":"holder-3","withheld":"view_range"}
```

`path` is where the bytes came from, in one closed set (`CHANNEL_WRITE_PATHS`,
`src/observability/journal.js`):

| Path | The bytes were | Written by |
| --- | --- | --- |
| `relay` | sent by the backend, and this leg is writing them on, a held copy included | the live relay of a play or configuration frame, a control dialog, a held resource pack in the state the backend sent it |
| `replay` | held by the state cache, and this leg wrote them again | the attach replay, the landing's configuration, a restore after a failed transfer, the pre-warm configuration a client that arrives mid-phase receives |
| `synth` | authored by this proxy | the synthesized position, a skin, a notice, a virtual player's frames, the mode frames a spectator is told, both picker dialogs, the recording the picker serves, and a held resource pack re-encoded from the configuration state into play |

**A body is kept once.** A `relay` record carries no `b64` at any size, because the `s2c`
record for the same frame already holds those bytes: the frame reached this process once, and
a record that copied it would double the one shard a diagnosis reads. A `replay` and a
`synth` record carry theirs, because no `s2c` record holds bytes the cache or the proxy
authored, and a replay may be written hours after the frame that filled the cache.

A `withheld` record is a frame that never reached a socket. It carries the name, the length
and the reason, and no body, because nothing was sent. The reason is the leg's own word for
the rule that refused it (`CHANNEL_FRAME_REASONS` and `WITHHELD_REASONS`,
`src/legs/live-front.js`): `mode` is the body's game mode and abilities withheld from a
spectator, `screen` a screen a spectator cannot answer, and `view_range` a chunk outside the
square the client was last told to keep. The channel's own row carries the square that judged
it (`viewX`, `viewZ`, `viewRadius`), which is #1040's third argument: a square the client never
read withholds nothing, and the absence is a state a run can read.

**What it costs.** A `relay` record is under 200 bytes with no body in it, and
`test/observability/journal.test.js` fails at 200. One record is written per channel, so a body
with a driver and one spectator costs two. At the frame rate #217 measured — 441 frames a
second, 98% of them the entity stream, which the name policy drops — a lane writes about 8.8
relay records a second per channel, which at that bound is at most about 6 MiB an hour per
channel. A loopback socket with one channel wrote 169 bytes a record, so the real figure is
about 5 MiB.

The 256 MiB budget divided by the bound is **about 42 hours for one client and about 21 for a
driver and one spectator**, before the `s2c`, `bulk` and `events` shards take their share. So
the horizon is no longer 48 hours by construction: it is about 42 hours divided by the number
of channels, and it shrinks as a body gathers spectators. That is the price of the stream, and
it is why a `relay` record keeps no body: with the bytes it would be the whole budget in a few
hours.

A record is not a decoded frame. It says the leg handed the socket these bytes, and never that
the client read them: the library's writer answers nothing, and a frame the library dropped
after the leg's own writable check has no record here.

**What it does not do.** It does not explain a stuck screen; it makes the next reading of one
falsifiable.

A record here means the frame left. **A frame a funnel refused writes no `f2c` record**, so a
frame absent from the journal is either one that never reached this leg or one the leg declined
to send, and the leg's own line is what tells them apart: `clientboundRefused` for the
clientbound policy, `clientboundStateMismatch` for a state the client cannot parse,
`clientboundSocketClosed` for a socket that can take no bytes. That absence is deliberate: the
record is the stream a client was handed, and a refusal is its own fact with its own count and
its own line.

**This is the only file of bytes the front leg keeps.** The leg writes no second, unbounded copy
of what it handed a socket. Such a dump cannot say which client a line belongs to, and it cannot
separate a delivered frame from one the wire check or the socket refused. It would also keep the
bytes of names the policy skips. So a body the policy drops or trims is not recorded anywhere
else, and the policy is the table in `src/observability/journal.js`.

Two clientbound frames are unrecorded for another reason, both written straight to the
library's writer because a funnel would refuse them or serialize them for the wrong phase: the
`finish_configuration` a landing ends its phase with, and the configuration `disconnect` that
ends a picker client. The second is the one a "why was this client ended" reading wants.
`configurationEnded` carries the reason the client ended and its name, and the sentence it was
sent is on the refusal's own record, whose `text` the call that counts the refusal writes
(`refuseAndCount`, `src/legs/live-front.js`).

A lifecycle event record:

```json
{"t":1762560000456,"event":"liveReady","front":"0.0.0.0:25565","account":"glowsquidye","accountUuid":"...","warm":true}
```

Every event carries `account`. An event about a body carries `body` too, and the heartbeat's `channels` rows carry `body` and `channel`. The table under "The identity on a record" says which key each record carries.

The service writes `startLive`, `liveReady`, `startLiveFailed`, `shutdown`, `legsClosed`, and the heartbeat's `channels` event from `src/service/start-live.js`. The core writes none. `legsClosed` is the teardown's own record: `reason` is what `core.stop` was given, `signal:<signal>` or `startup_failed:<stage>`; `closeMs` how long the two closes took; and `frontCloseError` and `backendCloseError` the message of a `close()` that threw, else `null`.

A picker lane dials no body before the front listens, because a claim is what dials a body. Its JSONL log carries `{"event":"backendBootSkipped","reason":"picker"}`, and its `liveReady` says `"boot":"skipped"`. That `liveReady` also reads `"backendConnected":null`, and `null` for `warm`, `configFrames` and `prefixFrames`: no body was dialled, so there is no cache to describe. A lane that dialled says `"boot":"dialled"` and the numbers of the body it dialled.

When a claim dials a body whose backend never sends the batch marker, the log carries `{"event":"warmFallback","stage":"claim"}` with `forced`, `chunkFrames`, `deliverableChunks` and `afterMs`. The landing record `claimBodyWarm` then says `"forced":true`.

### The name policy

One table decides what a frame costs. It is data in `src/observability/journal.js`:

| Policy | Names | Why |
| --- | --- | --- |
| `drop` | `entity_head_rotation`, `entity_look`, `entity_metadata`, `entity_move_look`, `entity_teleport`, `rel_entity_move`, `sync_entity_position` | The entity stream: the per-tick position and rotation deltas, plus the metadata a client merges into a body. It is 98% of the frames, and nobody replays a 25-byte delta. |
| `length` | `chunk_biomes`, `map_chunk`, `unload_chunk`, `update_light` | Terrain. About 100 KB a frame, and gigabytes a day. `len` is what a diagnosis reads from one. |
| `full` | Every other name, up to 8192 bytes | The frames a diagnosis reads, body and all. |

`spawn_entity`, `add_entity`, `entity_destroy`, and `remove_entities` stay at `full`, because a diagnosis of "present in the tab list, absent from the world" reads them.

The table decides a frame by its name, and the same name costs the same in either direction: a
`drop` name leaves no `s2c` record and no `f2c` record, and a `length` name is filed in the
`bulk` shard in both. Two rules are the record's and not the table's.

A `relay` `f2c` record carries no body at any size, because the `s2c` record for that frame
already holds it. And a `withheld` record carries neither a body nor the `lengthOnly` flag: it
says `withheld`, which is the reason nothing went out, where `lengthOnly` says the name policy
kept nothing. Both are one line in `frame()` and not a second table, because a second table is
the drift this page keeps deleting.

The recorded cost: dropping `entity_metadata` removes the journal's record of exactly the domain #213 changed. Entity behaviour is observable through client parity and the attach record (#218), not through the journal.

### The manifest

One manifest per sealed shard. A reader reads it before it reads the shard:

```json
{"shard":"journal-2026-11-17T14-frames-77.ndjson.gz","kind":"frames","hour":"2026-11-17T14","from":1762560000123,"to":1762563600456,"lines":812,"bytes":74213,"gzBytes":9124,"names":{"player_info":318,"login":2},"bytesByName":{"player_info":61204,"login":290}}
```

| Field | Meaning |
| --- | --- |
| `shard`, `kind`, `hour` | The file, its kind, and the hour it covers. |
| `from`, `to` | The first and last `t` in the shard. |
| `lines` | Records in the shard. |
| `bytes` | The NDJSON the records made, before compression. |
| `gzBytes` | The sealed file's size. |
| `names` | One entry per frame name, or `event:<name>` for a lifecycle record, busiest first. |
| `bytesByName` | What each name costs on disk. This is the number the 48-hour budget rests on: the horizon holds while a kept frame averages under about 120 bytes of body. |

A shard still being written has no manifest. `node tools/journal.mjs manifest` derives one for it and marks it `"live":true`.

### Reconstruction

Records are appended synchronously in the order the frames crossed each leg. A reconstruction reads the shards hour by hour, merges the kind shards of each hour by `t`, and then:

1. Orders records by `t`.
2. Joins `s2c` and `c2s` records on `state` and `name`.
3. Reads each `f2c` record against the `s2c` record for the same `state` and `name` that precedes it, which is how a relay is told from a replay: a relay's bytes are that record's, and a replay's are its own `b64`.
4. Matches lifecycle events to frames by `t`.
5. Matches OTLP log records by `timeUnixNano` (journal `t` × 1,000,000) and the same `event` name.

Because `t` is captured when the frame reaches the core, a client action (`c2s`) and the server response it triggers (`s2c`) are ordered by their own timestamps, not by a shared sequence number. A clock that steps backwards reorders adjacent records; the file and line order inside one shard still holds.

### Sealing and retention

A shard seals on three triggers: its hour turns, the next record would push it past `MONOPLAYER_JOURNAL_MAX_BYTES`, or the journal closes. A single record larger than the threshold is written to an empty shard, which seals on the next record.

The directory also has a budget, enforced on start, after every seal, and at close (#96):

- The oldest shards go first, in the reader's order: hour, then sequence, then kind.
- A shard older than `MONOPLAYER_JOURNAL_MAX_AGE_MS` goes even when the directory is under its byte budget. Its manifest goes with it.
- `MONOPLAYER_JOURNAL_MAX_TOTAL_BYTES` bounds the directory. A shard being written is never pruned, because `MONOPLAYER_JOURNAL_MAX_BYTES` bounds it, so the directory holds at most the budget plus one shard per kind.
- A name that is not a journal name is never deleted.

The journal prunes itself because nothing else can see it: on the deployed lane it lives on the pod's own `emptyDir`, which dies with the pod. No CronJob or node janitor can reach it.

A seal alone deletes nothing. One measured session wrote 393.5 MB in 96.5 minutes, and journal segments filled the 1 GiB custody volume until the front CrashLooped on ENOSPC (#96). `MONOPLAYER_JOURNAL_MAX_AGE_MS` sets the 48-hour horizon, and dropping the entity stream is what makes it affordable. What an hour of frames actually costs is the frames shard's own manifest: `bytes` over the hour it covers, which `node tools/journal.mjs manifest` prints for a live shard or a sealed one. That figure moves with the lane's frame mix and with the `f2c` records #1143 writes per channel, so on a busy body the byte budget ends a shard's life before the age cap does, and the paragraph above divides the budget by the `f2c` share alone.

The journal never shares the custody volume. It lives at `MONOPLAYER_JOURNAL_DIR`, `/tmp/journal` on the deployed lane, on its own `emptyDir` with a `sizeLimit` of `512Mi`. The deployment sets a 256 MiB budget and a 64 MiB seal threshold, so the directory holds at most 256 MiB + 3 × 64 MiB, and the limit sits above that.

**The journal does not survive a restart.** The `emptyDir` dies with the pod, so "48 hours" means 48 hours or since the last restart, whichever is shorter. Nothing durable holds frames: the JSONL log and OTLP are the durable record, and they carry events and counters, not bodies.

When its volume has no room for the budget plus one shard per kind, the journal opens no file and the service logs `journalVolumeFull` with the path, then starts the front anyway: a diagnostic artifact does not take the service down with it. A write that hits a full volume stops the journal the same way.

The heartbeat's `journal` object reports `disabledReason` when the journal is off, and `dirBytes`, the directory's own footprint.

### Privacy

The journal and telemetry never record secrets or chat content.

- Frame names `chat_message`, `system_chat`, `player_chat`, `profileless_chat`, `chat_command`, `chat_command_signed`, `cookie_response`, and `store_cookie` are skipped.
- Frame names matching `/token|secret|password/i` are skipped.
- Journal event fields and telemetry attributes whose key matches `/(token|secret|password|authorization|cookie|credential|device_code|user_code)/i` are dropped.
- String values pass through the JSONL log redaction rules, which rewrite a bearer value behind its scheme word (`Authorization: Bearer` becomes `Authorization=[REDACTED]`).
- Account UUIDs, profile names, and aliases are recorded. Tokens, passwords, and message bodies are not.

The name policy drops frames for volume, not for privacy: `stats().dropped` counts those, and `stats().skipped` counts the privacy skips.
## One command per question

Two CLIs answer the questions this file describes. Neither needs a shell
pipeline: a `grep` of a pretty-printed line is not a JSON document.

`tools/journal.mjs` reads a journal directory, one journal file, or the JSONL
log. The path defaults to `MONOPLAYER_JOURNAL_DIR`, and to `MONOPLAYER_LOG` for
`heartbeat`.

```bash
node tools/journal.mjs manifest --path /tmp/journal
node tools/journal.mjs tail 20 --path /tmp/journal
node tools/journal.mjs heartbeat --path monoplayer.jsonl
node tools/journal.mjs names map_chunk --path /tmp/journal
node tools/journal.mjs tail 1 --name map_chunk --path /tmp/journal
node tools/journal.mjs window 60 --dir s2c --path /tmp/journal
node tools/journal.mjs tail 20 --dir f2c --channel holder-3 --path /tmp/journal
node tools/journal.mjs tail 20 --event configurationEnded --path monoplayer.jsonl
```

- `manifest` prints one line per shard: hour, time range, line count, byte
  counts, and the frames it holds. Read this first: it is how a reader skips the
  shards that hold nothing it wants, and it is the only command that checks a
  sealed shard without decompressing it.
- `tail [n]` prints the last n records, one JSON per line. The default is 10.
- `names [pattern]` prints one line per frame name, direction, and state, with
  `count`, `bytes`, `first`, and `last`. The pattern is a substring of the name.
- `window <seconds>` prints the same rows over the seconds before the newest
  frame in the journal.
- `--name`, `--dir`, `--channel`, and `--state` narrow the records `tail` prints and
  the counts `names` and `window` make. `names <pattern>` is `--name` for the
  summary. `--dir` takes `s2c`, `c2s` or `f2c`, and `--channel` is the one command
  that answers what one connection was handed: `--dir f2c --channel <id>` is that
  channel's frames and the ones withheld from it, in order. `heartbeat` and
  `manifest` read no record those flags select.
- `--event <name>` narrows `tail` to the records whose `event` is exactly that
  name, which is how "why was this client ended" is one command
  (`configurationEnded` carries the `reason`). An event is not a frame: it has no
  direction, name, or state, so `names` and `window` count none of them, and
  `heartbeat` and `manifest` read no record the flag could narrow. Those four
  refuse it rather than drop it, and so does a `tail` that holds `--event` beside
  `--name`, `--dir`, or `--state`: a lifecycle record carries none of the three,
  so no record could match both.
- An event name nothing wrote prints nothing on stdout and exits 0, and one line
  on stderr says which events the source does hold, or that it holds none. The
  line answers the question the empty stdout raises. It also names the source:
  the journal holds the events the service writes, and `configurationEnded` is
  written by the front leg, so it reaches the JSONL log and no shard. A
  misspelled name therefore reads as an empty answer, and that line is what shows
  it.
- `--path` takes the directory, or one shard, which is what the manifest gives
  you. A `.ndjson.gz` shard reads the same as a plain one.

Every record the service writes ends with a newline. A terminated line that is
not JSON fails with `path:line`, so a torn record is visible instead of counted.
An unterminated last line is skipped: the service may still be writing it.

`tools/protocol.mjs` answers protocol questions from the installed data: 26.1
from the npm package, 26.2 from `vendor/minecraft-data-26.2`.

```bash
node tools/protocol.mjs packets 26.2 play toClient
node tools/protocol.mjs frame 26.2 play toClient map_chunk
node tools/protocol.mjs diff 26.1 26.2 play toClient
```

`packets` prints one `<hex id> <name>` line per frame. `frame` prints the id,
the param type, and one line per top-level field. `diff` prints the frames
added, removed, and changed, following each named type to its definition. When
the change sits in an unnamed container entry, `diff` names the branch with
`at <path>`.
