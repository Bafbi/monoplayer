# Transparency: what the server sees

The goal is a puppet the backend cannot tell from a normal client. This page is
the contract: what the proxy sends, what it does not send yet, what each claim
rests on, and where the limits are.

Every claim here is the **driver**'s, on the body their claim holds. A
**spectator** receives the body's world and the body itself, and nothing it sends
reaches the server, so a spectator carries no claim on this page.

One thing a spectator sends is read now, and it changes nothing on this page. Its
client says where it is, and the proxy draws it for the body's other channels: the
driver sees who is watching, and two spectators see each other
([#636](https://github.com/Bafbi/monoplayer/issues/636)). The front takes the pose
out of that frame and passes the frame to nothing else (#269). A pose frame is used
for that draw and counted as used, and every other frame that client sends is
dropped ([#1022](https://github.com/Bafbi/monoplayer/issues/1022)). None of them
enters the relay's serverbound pipeline, and no frame on the puppet's connection
names that player. A server that sees a spectator's coordinates would be a server
that knows the player exists, which is the difference this page is about. `O71`
reads the
fake backend's own counters across a spectator's landing and its movement to prove
the stream is untouched, and it reads the frames the draw is made of on the
driver's socket.

The **picker**'s
frames are a known difference, not a claim about a direct connection: the table
below marks the row, and [one account, many bodies](adr/one-account-many-bodies.md)
is why. The vocabulary is [the glossary](../GLOSSARY.md)'s: body, claim, channel,
driver, spectator, picker.

Spec: [#11](https://github.com/Bafbi/monoplayer/issues/11). The contracts the
proxy keeps are in [product-core.md](product-core.md); the testbed and the
observer run are in [testbed-transfer.md](testbed-transfer.md).

## The contract at a glance

| Behaviour | State | Ticket |
|---|---|---|
| The server sees the account, never the driver of the body | done | [#5](https://github.com/Bafbi/monoplayer/issues/5) |
| The server sees the Fabric Loader brand | done | [#17](https://github.com/Bafbi/monoplayer/issues/17) |
| The server sees the backend's view distance, not the driver's | done | [#18](https://github.com/Bafbi/monoplayer/issues/18) |
| The server sees the driver's locale, skin parts, main hand, chat settings | done | [#18](https://github.com/Bafbi/monoplayer/issues/18) |
| A driver can claim a body while its server is still configuring | done | [#16](https://github.com/Bafbi/monoplayer/issues/16) |
| The driver's chat and commands are spoken as the account | built, off by default | [#19](https://github.com/Bafbi/monoplayer/issues/19) |
| The driver's own player wears the puppet's skin | built, on by default | [#99](https://github.com/Bafbi/monoplayer/issues/99) |
| A dialog reaches the driver, who answers it, and the answer reaches the server | built | [#16](https://github.com/Bafbi/monoplayer/issues/16) |
| The driver answers every play dialog, and the puppet never clicks one | built | [#20](https://github.com/Bafbi/monoplayer/issues/20) |
| The driver answers configuration gates, including the code of conduct | built | [#21](https://github.com/Bafbi/monoplayer/issues/21) |
| A followed transfer keeps the driver connected | built, on by default | [#22](https://github.com/Bafbi/monoplayer/issues/22) |
| Proxy notices reach the driver as a toast | built, real-client display unverified | [#15](https://github.com/Bafbi/monoplayer/issues/15), [#62](https://github.com/Bafbi/monoplayer/issues/62) |
| The picker's frames are Monoplayer's own, sent with no backend behind them | **known difference** | [#257](https://github.com/Bafbi/monoplayer/issues/257) |
| The proxy's egress address is accepted as different | **accepted limit** | [#11](https://github.com/Bafbi/monoplayer/issues/11) |

The rows are claims about a direct connection. Two are marked: the picker's frames,
which are a known difference, and the egress address, which is the one accepted
limit. The front writes the picker's frames during the configuration phase, before a
claim has dialled anything: the configuration baseline and the dialog, both the
front's
([product-core.md](product-core.md#the-configuration-baseline-and-the-picker-257)).
A direct connection to that server has no counterpart for them. A comparison of two
claimed bodies does not contain them; a comparison that starts at a join meets them
on the proxied side.

## Client identity

The proxy writes the client's identity on the puppet leg. The driver's client is
a different connection; nothing it sends on these frames is forwarded raw.

| Field | Value the server sees | Ticket |
|---|---|---|
| Brand (`minecraft:brand`) | `fabric`, in the configuration phase, once per backend connection | [#17](https://github.com/Bafbi/monoplayer/issues/17) |
| Locale, skin parts, main hand, chat settings | The last driver's values once a body is claimed; vanilla defaults before that | [#18](https://github.com/Bafbi/monoplayer/issues/18) |
| View distance | The view distance the backend advertises in its play login, which is the server's cap | [#18](https://github.com/Bafbi/monoplayer/issues/18) |

The view distance is deliberately not the driver's. A server sends chunks for
the view distance the client requests, so a driver on a short render distance
would shrink the world the proxy caches for the body. The puppet asks for the
cap; the driver's own render distance stays local.

The state cache is raised to hold that view distance. The chunk ring holds the
square the server sends, plus one ring for the overlap while a moving player's
new chunks arrive before the old ones unload:

| Backend view distance | Chunks held |
|---|---|
| 10 (Paper default) | 529 |
| 16 | 1225 |
| 32 | 4489 |

The ring never lowers its bound, and `reset()` keeps it. `cache.stats()`
reports `chunkBound` and `chunkBytes` (the measured bytes the ring holds), and
the core logs both under `backendViewDistance` on every backend login, so the
number comes from the running proxy rather than from a table. Optimising that
memory is a later task.

## A client's own player

This is the one section on this page that is not a claim about the server, which is
why the table above lists no row for it. The frame below is clientbound, written by
the proxy for whoever reads it, so it reaches the body's driver and each of its
spectators ([#516](https://github.com/Bafbi/monoplayer/issues/516)).

The front leg authenticates the driver's client as that player, so the body the
client draws is the driver's own. The relayed `player_info` lists the puppet and
never the driver, and a client resolves a player's skin from that player's
`player_info` entry. With no entry for its own UUID it falls back to a vanilla
default, so before [#99](https://github.com/Bafbi/monoplayer/issues/99) the driver
saw steve, alex, or one of the 26.x defaults on their own body rather than their
own skin.

`skin.showPuppetSkin` (on by default, `MONOPLAYER_SKIN_SHOW_PUPPET=0` to turn
it off) is the proxy's one switch for skin entries, and off means no entry carrying a
skin, the puppet's or a spectator's. An entry that only names a body (#636's
announcement, below) is written either way. It carries a property only while the switch
is on.

With the switch on, every entry the proxy writes for a player whose skin it holds
carries that player's own. The puppet's goes to every channel of the body. Each
spectator's goes to its own channel, and to every channel that is told about that
spectator. Which entry a client receives is the whole rule
([#614](https://github.com/Bafbi/monoplayer/issues/614),
[#618](https://github.com/Bafbi/monoplayer/issues/618),
[#685](https://github.com/Bafbi/monoplayer/issues/685)):

| Entry | Who receives it | Why |
|---|---|---|
| The body's, naming the puppet | every channel of the body: its driver and each spectator | A client draws a player from that player's entry, and the cache keeps no `player_info` at all (#1027), so nothing a spectator is replayed names the body it lands in. The entry is written on every pass, so a channel that arrives late is told who the body is. The backend's own textures property is what makes it writable: a backend that states none leaves the proxy with no entry to write, and #1031 is that gap |
| The driver's own, naming the uuid the front verified | the body, once per play state | The client draws the body it controls from the entry naming that player, which is what [#99](https://github.com/Bafbi/monoplayer/issues/99) measured |
| The spectator's own, naming the uuid the front verified for that client | that spectator's channel alone, at its landing | Its own client draws that body, and with no entry it resolves `DefaultPlayerSkin.get(uuid)`: a vanilla default, measured in [skin-verdict.md](../testdata/skin-verdict.md). The property is the account's own, from the `hasJoined` answer the front verified, and never the puppet's. An entry that names a spectator with the puppet's property is what [#516](https://github.com/Bafbi/monoplayer/issues/516) introduced, and its third item in [#614](https://github.com/Bafbi/monoplayer/issues/614) is the report |
| The same spectator's, on a channel that does not speak for it | every other channel of the body: its driver's, and each other spectator's | A client draws a player it does not control from that player's entry, and an entry with no property is a vanilla default. Before [#685](https://github.com/Bafbi/monoplayer/issues/685) this entry carried no property at all, so a driver drew every spectator in a default and one spectator drew another in one. It is the same property as the row above, off the same record, so a spectator wears one skin on every channel of the body |

| Fact | Why |
|---|---|
| The puppet's property is the server's own, and a spectator's is its account's own | The proxy invents no skin. A proxy that saw no `player_info` from the backend writes no frame for the puppet, and a property it cannot read is not a property it has. The puppet's property and name come from the puppet's own entry, chosen by the UUID the config resolved for the account, so a frame that also lists other players never donates their skins or their names. A spectator's property is the one its own `hasJoined` answer carried: the front verifies that account before it lands the client. An answer with no property is a spectator the proxy writes no entry carrying a skin for, and every client keeps the default for that player |
| No entry carries `update_listed` | The client's tab list is its own listed set, which only that action fills, so no entry gains a line beside the puppet's |
| The spectator's own entry is owed at its landing | Its landing is the play state it holds: one connection, one entry map. Nothing rewrites it afterwards, because a change of the puppet's property is not a change of the spectator's account. A new play state would be owed it again, and no path sends a spectator into one today: the reconfiguration round is written to the driver's connection alone (`startReconfiguration`, #22) |
| One record holds a spectator's skin | The property lives with the spectator, in the per-channel map the service keeps (`spectators`, `src/service/monoplayer.js`). The two writers read it and keep no copy: the entry on that spectator's own channel (`sendSpectatorSkin`) and the announcement of that player on every other channel (`entryFor`). A landing is the one write that sets it, so the two cannot disagree about a skin |
| The entry naming another client's body is owed on every pass | The pass is a channel that has just been handed a body, or one whose client's entity map was voided by a world change, so the announcement and the body it belongs to are written again (`src/core/virtual-players.js`). A channel that arrives late therefore learns who is watching, and what each of them wears |
| The driver's entry is owed once per play state | An entry the client already holds wins over a later `add_player` for the same UUID, so a second frame for one play state would be a write nobody sees. A reconfiguration is a new play state: the client builds a new `ClientPacketListener`, whose entry map starts empty, so the frame goes out again after a transfer ([#134](https://github.com/Bafbi/monoplayer/issues/134)) |
| The body's entry is owed on every pass | The pass is a client that has just been handed the body, so the entry is a fact about that client's play state and not about the property. A new property value rewrites it for every channel at once |
| An unsigned property would work too | The client asks for a secure property only for players other than the one it controls. The frame carries the property as it arrived, so the proxy adds no signature and strips none |

The driver's entry is written to the body, because the core holds no channel id for the
driver (#525). A spectator therefore also holds an entry naming the driver, a player it
does not control, which its client draws nothing from.

A spectator's own player wears its account's skin, because an entry names it (#618), and
every other client on the body draws that spectator in the same skin, because the entry
that names it for them carries the same property (#685). Before #618 the spectator's own
client resolved `DefaultPlayerSkin.get(uuid)`, a vanilla default recorded in
[skin-verdict.md](../testdata/skin-verdict.md). Before #685 every other client did too,
because the entry that told one channel about another client's body carried no property
at all.

The property is the one `hasJoined` answered the front with, so a lane whose answer
carries no `textures` property writes no entry carrying a skin for that spectator, and
every client keeps the default for it. The proxy still invents no skin.

The two writes differ in one measured way. A client asks for a signed property only for
a player it does not control: `PlayerInfo.createSkinLookup` passes
`requireSecure = !isLocalPlayer(profileId)`, as
[skin-verdict.md](../testdata/skin-verdict.md) records. The entry naming a spectator on
its own channel may therefore carry the property unsigned. The entry naming that
spectator for another client may not. The proxy carries the property as `hasJoined`
answered it, signed, and adds no signature and strips none.

What a client *draws* for a body it does not drive is unmeasured: the frames are
checkable and the rendering is not.
[#325](https://github.com/Bafbi/monoplayer/issues/325) is the row that would measure it.

The measured answer to the ticket's open question — does a 26.x client accept a
`textures` property signed for a different profile UUID — is yes. Three runs on
a real 26.2 client through the dev lane, with the texture the client resolved in
each case, are in [skin-verdict.md](../testdata/skin-verdict.md).

Two limits follow from the same client code. A skin change the server sends later
in the session does not reach the driver, because the client keeps the entry it
holds. And a client that already holds an entry for the driver's UUID would keep
that entry's skin: the proxy never lists the driver, so this has not been seen.

A third limit is the config's. The frame names the puppet's own entry, chosen by
the UUID the lane resolved for the account. A lane that resolves a UUID the
backend never lists writes no frame at all, and the record is an absence:
`puppetSkinKnown` never appears, and no event says the property is missing. A
stale UUID therefore looks like a backend that lists the puppet late, until that
listing arrives: a listed puppet writes `puppetSkinKnown`, and a stale UUID never
does.

What the proxy says about it, one event per thing that happened. A `Fields` cell is the keys the
record's `log(...)` call sites in `src/service/monoplayer.js` pass, and the `Meaning` cell says which of
them a site can leave out. `test/tooling/transparency-skin-fields.test.js` reads the cells and the call
sites against each other in both directions. It also reads these row names against the events the
service writes, so a record this page leaves out fails there rather than going unstated:

| Event | Fields | Meaning |
|---|---|---|
| `puppetSkinKnown` | `uuid`, `signed`, `was`, `value` | A `player_info` frame carried the puppet's own textures property whose value differs from the one held. `signed` is whether that property carried a signature. `was` is the value it replaced, and null the first time. Once per change, not once per frame, so a value the backend repeats after another logs again |
| `puppetSkinSent` | `name`, `reason`, `signed`, `puppet` | One entry was written to the body's channels, named by `name`. `signed` is whether the puppet's textures property carried a signature. `puppet` says which entry it is: `true` for the body's, naming the puppet, and `false` for the driver's own. Whether the client applied it is the client's business, and only a client reading says. `reason` is what asked for it: `attach`, `early_attach`, `transfer`, `reconfigure`, `transfer_restored`, `spectate`, or `property_arrived` |
| `puppetSkinRefused` | `reason`, `error`, `puppet` | The packet could not be built (`packet`), or the leg found no channel of the body to write to (`write_failed`). `error` is absent when nothing threw. An entry that reached nobody is not counted as sent, so the next pass writes it |
| `puppetSkinWithheld` | `name`, `reason`, `puppet` | A frame could not be written because no profile was named for it: a driver the front gave no UUID or name, on an entry that is the driver's own (`no_identity`). It is read at the replay, at a spectator's landing, and when the property arrived. No later frame repairs that. A missing property is not reported: it normally arrives a moment after the attach, and the frame then goes out under `property_arrived`. A packet or write failure is `puppetSkinRefused` |
| `puppetSkinUnidentified` | `reason` | A frame carried a skin and the config names no puppet UUID (`no_puppet_uuid`), so the proxy has no entry to attribute it to. Said once per process, and only while `skin.showPuppetSkin` is on, because with it off no frame would be written either |
| `spectatorSkinSent` | `channel`, `name` | One entry was written on a spectator's own channel, naming that spectator and carrying the skin its account's answer carried. Written once, at that client's landing |
| `spectatorSkinRefused` | `channel`, `name`, `reason`, `error` | The packet could not be built (`packet`), or the leg found no channel to write it to (`write_failed`). `error` is absent when nothing threw |
| `spectatorSkinWithheld` | `channel`, `name`, `reason` | A landing had a skin and no identity to name it with (`no_identity`). No later frame repairs it |

## Chat and commands

Clientbound `system_chat` and `profileless_chat` reach every channel on the body
live and are never cached, so a client reads only the chat that arrives after it
joined. A spectator reads the body's chat and answers none of it.

The driver's own chat frames are never forwarded. A signature made with the
driver's key is invalid on the puppet's connection, and its offset means nothing
on the puppet's window. `MONOPLAYER_CHAT=full` speaks the text as the account
instead: the puppet re-signs it with its own profile keys and window, and the
server's signed `player_chat` is relayed back
([#19](https://github.com/Bafbi/monoplayer/issues/19)).

`MONOPLAYER_CHAT=commands` speaks the driver's commands and keeps their chat
text dropped. It exists because a driver claiming a body needs `/profil`,
`/msg`, and `/tp` to reach the server, and it is the mode for a driver who
does not want the account talking in open chat
([#97](https://github.com/Bafbi/monoplayer/issues/97)). Its clientbound side is
`read-only`, so the driver reads exactly what that mode shows: command feedback
arrives as `system_chat` and displays, and a reply the server sends as signed
player chat does not. Which frame a whisper takes is not settled here: no run
has shown it, and a real client on a repo-deployed lane is what would.

The default stays `read-only` because `full`'s signed path has been proven
offline only. Three consequences once `full` is on: the driver's own signature and session
key never reach the server; a message the server rejects arrives back as a
rejection on GlowSquidye; and the driver's client receives `player_chat` from
another connection, so its per-sender signature chain is out of order. The
expectation is that the message still displays with a broken-chain marker. No
run has confirmed that: `mise run driver:parity` compares 12 client-state
fields, none of them chat text, and the client driver reads no chat history. The
protocol bot cannot either: it decodes frames, never renders them.

The proxy answers the backend's own acknowledgements and keeps its own
last-seen window. The driver's session key and acknowledgements never reach the
backend, in any mode.

## Dialogs and configuration gates

A dialog is a server question the driver answers. Monoplayer relays it to the
body's driver, forwards the driver's click to the server as the puppet's own
frame, and holds the last unanswered dialog: a dialog that arrives while nobody
drives the body waits, and is re-sent when a driver claims it in its phase. There
is no timeout and no auto-click, so a dialog is never answered by the proxy while
a driver is looking at it. A spectator is not an answerer: its click is dropped at
the front before the core sees it, so a dialog is the driver's or it waits.

Two answerers could collide, and the proxy keeps them apart. A play dialog is
never the puppet's: `decideDialogAutoAnswer` refuses every play dialog, driven
or not, so the driver answers it or it waits
([#20](https://github.com/Bafbi/monoplayer/issues/20)). The auto-click survives
for one case only, a configuration gate with no driver on the body, and it stands
down as soon as a driver can answer. What that headless configuration session
does is [#21](https://github.com/Bafbi/monoplayer/issues/21).

The code of conduct is the one gate the protocol library answers itself. Its
configuration handler writes `accept_code_of_conduct` as soon as the gate
arrives, before the core sees the frame. The backend leg therefore wraps that
connection's writer, and the accept becomes the leg's decision. While a driver
holds the body the library's frame is dropped, and the driver answers the gate over
the relay path above. With no driver on it the leg sends the accept and logs
`codeOfConductAccepted`, so a headless session is not left at a gate. The leg
also reports that answer to the core, which therefore never holds a gate the
server already considers closed. A driver keeps the gate as long as it takes. The
last driver leaving is the second way into that headless branch: the core asks the
leg for the answer it would have given with no driver on the body. The gate is
answered as the puppet and logged, so no frame pretends a driver clicked it
([#73](https://github.com/Bafbi/monoplayer/issues/73)). Neither branch has a
timeout. The relay and hold path this section describes is #16.

## A followed transfer

The proxy follows the transfer on the puppet leg with handshake intent 3, so the
server sees a normal accepting client.

The kept connection is on (`transfer.keepConnection`, default `true`). The
driver keeps the socket: on the transfer intent, before the target is dialled,
the proxy writes `start_configuration` on the driver's own connection, so the
loading screen replaces a frozen world immediately. The proxy then relays the
target's configuration frames and its `finish_configuration`, and then the
target's play login and join state. The client lands on the new server without
rejoining ([#22](https://github.com/Bafbi/monoplayer/issues/22)). A target the
proxy gives up on restores the pre-transfer state on that same connection. With
`transfer.keepConnection: false` the driver is detached with a moving reason
instead, and rejoins the proxy once the puppet is warm on the target.

The notice is the proxy's own: a synthetic advancement with a visible toast,
removed in the same call so the client keeps no ghost advancement, with a local
`system_chat` line as the fallback
([#15](https://github.com/Bafbi/monoplayer/issues/15)).

## Known limits

- **The proxy's egress address is the one accepted difference.** The backend
  sees the proxy host, which reads as a client behind a VPN. IP forwarding is
  out of scope.
- **No comparison declares the picker's frames yet.** They are the known difference
  the table marks, and a comparison that starts at a join meets frames only the
  proxied client saw. `mise run parity:run` composes a front with no picker, so they
  never appear there; `mise run driver:parity` on a lane that serves one reads the
  picker and never settles in a world. Declaring them is a policy row in a
  comparison, which is code
  ([#13](https://github.com/Bafbi/monoplayer/issues/13),
  [#62](https://github.com/Bafbi/monoplayer/issues/62),
  [#517](https://github.com/Bafbi/monoplayer/issues/517)).
- **A detach keeps the last driver's client information.** A real client's
  options survive a reconnect, so the puppet does not reset to defaults when
  the driver leaves. Only a fresh proxy process starts from them.
- **Before the play login there is no cap to request.** The protocol library
  sends Client Information once in the configuration phase with its default
  view distance of 10. The puppet re-sends the packet right after the play
  login with the backend's cap, so the value the server acts on is the cap.
- **A spectator's replay is bounded by the square its client is told; a driver's
  is not yet.** A client keeps the chunks inside the centre and radius it was last
  given and answers every other chunk frame with "Ignoring chunk since it's not in
  the view range", so the replay states that square in front of the first chunk and
  a spectator's channel withholds the chunks outside it (#1014). The rule and its
  reasons are in [product-core.md](product-core.md#what-a-spectator-may-be-shown-1014).
  A driver's attach still receives the rows the cache keeps on purpose, which is
  [#1040](https://github.com/Bafbi/monoplayer/issues/1040). What is still sent at a
  backend cap of 32 is up to 4489 chunk frames per attach;
  `cache.stats().chunkBytes` is the measured size, and the cache still holds the
  rows outside the square. Shrinking that is deferred with the rest of the memory
  work.
- **A service with no profile keys sends unsigned chat.** The pinned
  minecraft-protocol sends an unsigned frame rather than failing, and a server
  with `enforce-secure-profile` answers that by closing the connection. The
  backend leg logs `chatCapability` once per backend connection with
  `signed: true` or `signed: false`, so a live run answers the question before
  the default is flipped.
- **The proxy answers some connection mechanics itself.** Keep-alives, teleport
  ids, chunk-batch acknowledgements, and cookies are per-connection, so the
  puppet answers its own. The server sees a client that behaves normally. It
  does not see the driver's timings.
- **The resource pack is the driver's answer.** While a driver holds the body the
  puppet says nothing about the pack, and the status the driver's client sends
  reaches the server as the puppet's own frame. With no driver to answer, the
  puppet accepts and loads, and the held copy is offered to the next claim
  (#98). A body's spectators are offered the same copy, in the state each of them
  is in, because a client in play can read a pack the backend sent in
  configuration and a spectator is never in one ([#614](https://github.com/Bafbi/monoplayer/issues/614)).
  Their answer goes nowhere: a spectator's frames are dropped at the front, so a
  forced pack cannot be declined on a spectator's connection, and the puppet
  stays the account's answer.

## What proves it

Offline, at the core seam and on the loopback rung:

```bash
mise run check
```

- `test/core/client-settings.test.js` pins the brand payload, the
  view-distance cap, the cache raise, and the driver's fields reaching the
  backend.
- Loopback `O25` asserts one Fabric brand per backend connection, counted
  against the fake backend's logins.
- Loopback `O26` asserts the fake backend received the driver's `fr_fr`
  locale, `96` skin parts, and off-hand main hand, with view distance `10`
  (the fake backend's advertised cap) even though that bot asked for `2`.
- `test/core/relay.test.js` pins `settings` as a rewritten frame: the
  driver's client information never crosses the backend raw.
- Loopback `O60` puts a driver and a spectator on one body, `O62` proves the
  picker's Spectate verb lands a client that sends nothing on to the backend, and
  `O63` proves a body nobody drives is still watchable. What a protocol bot
  cannot prove is what a vanilla client draws for a body it does not drive
  ([#325](https://github.com/Bafbi/monoplayer/issues/325)).

## What the server sees

The server's own view is measured by a Paper observer plugin that records what
the server knows about a joining client, and one command produces the whole
report:

```bash
mise run observer:run
```

It installs the plugin, runs the direct baseline join and the puppet join,
fetches the log, and compares the two views field by field. The result is
`.reports/observer-report.json`; the exit status is 1 when any field is
unexplained. The field table and the expected differences are in
[testbed-transfer.md](testbed-transfer.md#the-servers-view).

The gate is measured on the observer's own Paper, `paper-conduct`, which serves
it. Paper 26.2 refuses to start with `enable-code-of-conduct=true` unless a
`codeofconduct` folder holds at least one document, so that lane carries one, and
a real client there would sit at the screen. The G0 driver row therefore keeps the
gate off, and the observer measures the sibling lane instead.

The run reports `codeOfConduct` and `codeOfConductAccepted` as observed on both
joins: the server sends the gate, and the accept arrives on the account's own
connection when the puppet leg answers it. That is the server-side witness for the
claim above, not only the loopback rung's.

## What the testbed does and does not prove

[testbed-transfer.md](testbed-transfer.md) runs two Paper servers and the proxy
under our control, so a switch can be repeated without a menu click and the
server's view can be measured.

It does not prove:

- **Rendering, UI, or vanilla acceptance.** A protocol bot proves the wire. The
  real client is the last rung, and it is the only witness for a loading
  screen, a toast, or a dialog.
- **The live Excalia servers.** They remain the final oracle; the testbed is a
  controlled stand-in with different plugins and different network paths.
- **The client side against a direct connection.** The observer covers what the
  server knows. Today the clientbound comparison is one assertion: `N13` on the
  online rung compares the attach replay's frame cut against what a real client
  decoded (`src/ladder/state-parity.js`, run with `mise run online`). The
  direct-versus-proxy comparison with the protocol bot is
  `mise run parity:run`
  ([#13](https://github.com/Bafbi/monoplayer/issues/13)). It lists frame and
  decoded-state differences and separates the expected ones from the
  unexplained. The same comparison with the client driver is `mise run
  driver:parity` ([#62](https://github.com/Bafbi/monoplayer/issues/62)). It
  passed on the dev lane on 2026-11-09 with 12 client-state fields: 9 same, 3
  expected, and 0 unexplained ([driver-lane.md](driver-lane.md)). That run
  predates the picker on that lane, which serves one since
  [#392](https://github.com/Bafbi/monoplayer/issues/392), so the proxied client
  now reads the picker first: the screen it compares is the known difference above
  and no row of that report declares it (#270).
