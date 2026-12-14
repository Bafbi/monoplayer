# Monoplayer client driver

A client-only Fabric mod for the official 26.2 client, the version the deployed
proxy, the dev lane, and the transfer testbed serve. The pin in
`build.gradle` follows the deployed proxy, and `test/driver/pin.test.js` fails
when the two drift apart. It exposes a
newline-delimited JSON control socket on `127.0.0.1:25599` so the scenario
controller can read client state and invoke vanilla interaction paths without
touching the compositor or the network stack.

## Build

```bash
mise run driver:build
```

The jar is `tools/driver/build/libs/monoplayer-driver-0.1.0.jar`. It declares the
one Minecraft version it is built for in `fabric.mod.json`, and Fabric refuses to
load it on any other version.

## Install on the display host

This is a script, not a mise task. The installer writes into a Prism root on the
machine it runs on, so it belongs to the host that holds that root.

```bash
# copy the jar to the host, then:
BASE=gate-b-player-262 INSTANCE=gate-b-player-262-fabric \
  tools/driver/install.sh /path/to/monoplayer-driver-0.1.0.jar
```

The installer clones a base Prism instance, reads its Minecraft version from
`mmc-pack.json` (so the version is not written down twice), adds Fabric Loader
0.20.1, and puts the driver in `minecraft/mods/`. It refuses to overwrite an
existing instance, so a second install needs a new `INSTANCE` or the old one
deleted.

The instance names are frozen (see
[deploy/driver/README.md](../../deploy/driver/README.md)): `gate-b-player` and
`gate-b-player-fabric` are the 26.1.2 pair, kept as the record of the G0 run on
that version. `gate-b-player-262` and `gate-b-player-262-fabric` are the 26.2
pair, and the only pair the current jar loads. Launch:

```bash
tools/nath.sh launch gate-b-player-262-fabric \
  -s "$(scripts/gate-lane.sh name)-paper.tail41e568.ts.net:25565" -a Bafbi
```

Run `mise run gate:up` in this checkout before the launch: a lane is derived from
the commit and the path, and a lane that has never run `up` is a hostname nothing
publishes. `mise run gate:status` says what this lane runs.

The address names the lane this checkout derives, and `scripts/gate-lane.sh name`
is the one owner of that name. The installer prints the same command for the lane
it runs in, so neither copy can drift from the lane the rungs use. A run against
another lane passes that lane's hostname to `-s`:
`monoplayer-gate-<instance>-paper.tail41e568.ts.net:25565`, where the instance is
what follows `monoplayer-gate-` in the name
[deploy/driver/README.md](../../deploy/driver/README.md) derives.

`tools/nath.sh` derives the Hyprland session on the host, so no caller supplies
`DISPLAY`, `WAYLAND_DISPLAY`, or `XDG_RUNTIME_DIR`.

The driver binds loopback only. From the workspace, forward it:

```bash
ssh -N -L 25599:127.0.0.1:25599 bafbi@nath.tail41e568.ts.net
node tools/driver/driver-client.mjs status
```

## One reading, as one command (#720)

`picker-read.mjs` takes the whole picker reading with that tunnel up: `status`, `screen`,
a `click` on the row the screen itself names, `screen` again, `click Spectate`, `screen`
after it, and the front's log lines for the frames it read. It writes
`.reports/picker-read.json` and prints the rows that held and the ones that did not.

```bash
node tools/driver/picker-read.mjs                    # the dev lane's front
node tools/driver/picker-read.mjs --log FILE         # a saved front log instead of kubectl
node tools/driver/picker-read.mjs --state unclaimed  # a body that stood after a claim ended
```

It presses a label it read and never an empty one: `click` with no argument sends
`label: ""`, which matches the first button on the screen. The run it belongs to, and the
lane it uses, are in [deploy/driver/README.md](../../deploy/driver/README.md).

## Commands

| Command | What it does |
|---|---|
| `status` | screen (class/title/narration), level/player, connected, the server address the client joined, position, yaw/pitch, health, food, dimension, loaded chunks, rendered sections, FPS, held item, `attackDown` and `useDown`: which mouse buttons are held, and `hit`: what the crosshair is on, as `entity`, `block` or `miss` |
| `screen` | current screen class, title, narration, and every widget it draws or hands a click to (label/class/active/visible/x/y/width/height), a container's children included; disconnect screens also report `reason` |
| `click <label>` | press the first visible button whose label contains `<label>` (case-insensitive); `{"label":".."}` or `{"index":n}` in raw JSON also work by exact label or position. The candidates are the rows `screen` reports, and `n` counts that list's visible buttons |
| `clickAt <x> <y>` | press whatever the screen gives a click at that point to, the point a `screen` read reported. When nothing there takes a click, it refuses with the rows it read |
| `interact [id]` | right-click the entity under the crosshair, or the entity `entities` reports with that id. Answers with that entity's row, the point the frame carries, and the frame's name. A press that reached no body refuses, with how many bodies the level held and the nearest one |
| `watch start [ms]` | arm the passive observation recorder: one JSON record per `ms` milliseconds (default 1000, floor 50). It reads the game and writes a file, and it presses nothing |
| `watch stop` | disarm it and answer with the file, the interval, the session's clock, the sample count and the file's size. Idempotent |
| `watch status` | the same answer without arming or disarming anything, and what `watch` with no argument does |
| `pause` | open the vanilla pause menu (Escape screen) |
| `move [ms]` | hold vanilla forward for `ms` (default 1000) |
| `look <yaw> <pitch>` | set player rotation |
| `break [x y z] [ms]` | break the block at the position; defaults to the ground block in front (never directly under the player) |
| `place [x y z] [ms]` | use the selected hotbar item on top of the support block; defaults to the block in front |
| `screenshot` | save a PNG under `minecraft/screenshots/` and return its path |
| `skin` | the body texture the client resolved for the player it controls, the same for every `player_info` entry it holds, those entries' textures properties, and the camera mode |
| `entities [radius]` | one row per entity in the client's level within `radius` blocks of the player it controls: id, registry type, UUID, name, position, distance, `local`, and a player's resolved skin. Shape below; the mod reports back the radius it used |
| `perspective [first\|third_back\|third_front]` | set the camera mode, so a screenshot shows the body rather than a hand |
| `inject_player_info` | deliver one clientbound `player_info` frame the caller encoded as hex: the driver decodes it with the client's own stream codec and hands it to the client's own packet listener, so the client validates it as it validates a frame from a server |
| `respawn` | send the client respawn command (use after a death screen) |
| `disconnect` | invoke the vanilla disconnect path |
| `quit` | stop the client process |

`place` needs an item in the selected hotbar slot. For the G0 scenario, run
`/give Bafbi minecraft:stone 64` through RCON first.

`break` and `place` go through the normal attack/use input path, so the server
sees the action, not just a client-side prediction. On void or thin maps, pass
explicit coordinates for the target/support block; the default break target is
the ground block in front, never the block underfoot.

## Skin and packet injection (#99)

`skin`, `perspective`, and `inject_player_info` exist for one measurement: what
skin a real client resolves for the body it controls. They are not cosmetic
helpers, and the injection is the only op that reaches the client's packet
handling, so it is bounded on purpose:

- it takes a frame someone else built, decodes it with
  `ClientboundPlayerInfoUpdatePacket.STREAM_CODEC`, and refuses a frame with
  trailing bytes;
- the bytes come from `src/core/skin.js` through the same protocol data the
  proxy serializes with, so the frame a run delivers is the frame a server sends;
- it reports what it delivered: the actions, every entry, whether the client
  already held that UUID, and whether the write happened at all.

`node src/driver/run.js --lane skin` drives the three cases (control, signed,
unsigned), one fresh client each, and writes `.reports/skin-report.json` with the
texture each case resolved and a third-person screenshot. `--lane skin --case
signed` runs one of them. The measurement and its answer are in
[testdata/skin-verdict.md](../../testdata/skin-verdict.md).

## Reading the world (#675)

`skin` answers the tab list: which `player_info` entries the client holds and what
skin each resolves to. `entities` answers the level: which bodies stand in that
client's world, where, and what skin it resolved for each. The pair is deliberate,
because neither answers the other's question.

An entry is not a body. A client holds a `player_info` entry for a player it never
spawns, so a full tab list and an empty world are one state (#632). A row is not the
property either. It reports the texture the client resolved for that body, so compare
the path with what the proxy wrote before calling the puppet's skin drawn.
[src/driver/skin.js](../../src/driver/skin.js) names both kinds. What one read still
cannot say, and what only a person can, is `ENTITY_LIMITS` in
[src/driver/entities.js](../../src/driver/entities.js).

The answer, one payload per call. `DriverServer.entityInfo` is the source; this is
the shape it writes.

```json
{
  "dimension": "minecraft:overworld",
  "radius": 64.0,
  "center": { "x": 0.5, "y": -60.0, "z": -4.5 },
  "inLevel": 2,
  "truncated": false,
  "entities": [
    {
      "id": 12,
      "type": "minecraft:player",
      "uuid": "6eb73524-ff88-4a62-a8d0-c63905e7afba",
      "name": "Bafbi",
      "pos": { "x": 0.5, "y": -60.0, "z": -4.5 },
      "distance": 0.0,
      "local": true,
      "player": true,
      "skin": { "body": "minecraft:skins/6523b6e2352be77336c291a64a22cdc1f85ac2a8", "cape": null, "model": "wide", "secure": true }
    },
    {
      "id": 1000000001,
      "type": "minecraft:player",
      "uuid": "ea45ba2e-f47d-43ee-9604-b20af90be1f1",
      "name": "Wiriaw",
      "pos": { "x": 2.5, "y": -60.0, "z": -4.5 },
      "distance": 2.0,
      "local": false,
      "player": true,
      "skin": { "body": "minecraft:skins/6523b6e2352be77336c291a64a22cdc1f85ac2a8", "cape": null, "model": "slim", "secure": true }
    }
  ]
}
```

`dimension` is the registry name of the level the read was taken in. `inLevel` is how
many the client held in its level before the radius filtered it,
`truncated` says the mod capped the rows this answer carries, and `radius` is the
number it filtered by, reported back rather than assumed by a caller. `local` marks
the row this client controls, so the payload carries the player it drives once.
`name` is the name the client draws: the profile name for a player, the type's name
otherwise. An id at or above `FIRST_VIRTUAL_ENTITY_ID`
([src/core/virtual-players.js](../../src/core/virtual-players.js)) is a body the proxy
minted.

The reader is [src/driver/entities.js](../../src/driver/entities.js):
`readEntityReading` normalizes the payload, `findEntity` takes a UUID or a client id,
`entityPresence` answers one UUID as data, and `describeEntity` writes the sentence a
report quotes: `entity ea45ba2e-… (Wiriaw) exists at (2.5, -60, -4.5), type
minecraft:player, not me`.

An answer names the frame it was read in. `complete: false` is a capped read, which
cannot say a body is absent, and its sentence says so instead. Absence names the radius
and how many entities the level held, so it never claims a fact about the whole level
from a filtered read.

## Pressing a row a label cannot name (#1198)

A dialog screen puts its buttons inside a scroll container, so the rows are the screen's
grandchildren. A reader that walked the screen's own children reported the container
`ScrollableLayout$Container` and never the row inside it. The container's message is
empty, so the one row a picker client must press arrived with no label at all.
`click` answered `no button matched` for a row a person can see.

`screen` now walks the widget tree the way vanilla dispatch does, so a container and its
children are both rows and every row names its class. `clickAt` asks the client's own
`getChildAt` descent for the row under the point, then requires that row to be one
`screen` reports. So a press cannot land on a widget a run never saw, and the answer
names the row it pressed. A row a container has scrolled out of view is not reached: the
point is on the container and on none of its children, so the descent stops at the
container and the press is refused.

A press that lands on nothing answers `ok: false` with `labels` and `rows`. `labels` is
what `click` has always answered with. `rows` names each row's rectangle, so a row with
no label is still named. When the point was on a row that would not take the click,
`refused` names that row's class.

An index in `click` counts the visible buttons of that list too, so an index and a label
cannot mean different rows, and the row #1198 could not press is now index 0. Both press
ops deliver the click the same way, through the widget's own `mouseClicked`. A visible
button that is inactive is refused by both, where `click` used to press it and report a
click that wrote nothing.

## Interacting with an entity (#1210)

`break` and `place` are blocks, and `entities` only reads. A right-click on a body is
`use_entity` serverbound, and until this op nothing in the mod could produce one. So the
owner's "my click on the server's PNJ does nothing" had three causes that read the same from
outside: a click a GUI swallowed, a frame the front dropped, a frame the backend ignored.
`interact` tells the first from the other two.

Two ways to name the target. With no argument it presses the entity the client itself has
under the crosshair, read from `mc.hitResult`, the hit result the crosshair is drawn from.
With an id from `entities` it presses that body in the client's own level, which is the form
to use when the body is known by id: the crosshair picks only what the client is looking at.

Both forms press through `MultiPlayerGameMode.interact`, the call the client's own use
button reaches with a body under the crosshair. It writes one `ServerboundInteractPacket`,
then runs the client's local prediction and returns what it answered. The op does not read
that answer: a client's prediction is not the server's, and an op that reported it would
claim a delivery it cannot see. The mod builds no frame of its own, so what a run measures is
the client's.

The answer, one payload per call. `DriverServer.interact` is the source; this is the shape
it writes, with the numbers from the run below rounded for reading. The envelope wraps it: a
press answers `ok: true` with this payload under `data`, and a refusal answers `ok: false`
with its sentence at the top level and no `data`.

```json
{
  "targeted": "id",
  "frame": "use_entity",
  "hand": "main_hand",
  "shiftKeyDown": false,
  "reach": 3,
  "entity": {
    "id": 27,
    "type": "minecraft:sheep",
    "uuid": "ad375567-b611-48d9-a54e-73d3d7875b05",
    "name": "Sheep",
    "pos": { "x": 1.27, "y": -60.0, "z": 19.22 },
    "distance": 1.29,
    "local": false,
    "player": false,
    "skin": null
  },
  "hit": { "x": 1.27, "y": -59.35, "z": 19.22 }
}
```

`targeted` is what the caller named, `crosshair` or `id`. `frame` is the serverbound frame
the call writes, under the name the proxy's records give it, so one answer and one front
record read as the same event. `entity` is the row `entities` reports for that body and not
a second shape for it. `hit` is the point the frame carries. `reach` is
`Player.entityInteractionRange()`, the figure the gate below compared. The row's `distance`
is the feet-to-body number `entities` reports, which is not the eye-to-box measurement that
gate uses: the two are close and not the same number.

A press that reached no body answers `ok: false`. One reason is a crosshair on nothing, or
an id this client's level does not hold:

```json
{
  "ok": false,
  "error": "no entity under the crosshair (yaw -21.29334, pitch 0.0)",
  "inLevel": 13,
  "nearest": {
    "id": 27,
    "type": "minecraft:sheep",
    "uuid": "ad375567-b611-48d9-a54e-73d3d7875b05",
    "name": "Sheep",
    "pos": { "x": 0.77, "y": -60.0, "z": 35.81 },
    "distance": 12.74,
    "local": false,
    "player": false,
    "skin": null
  }
}
```

`inLevel` is how many bodies the level held, the number `entities` reports before its radius
filters, and `nearest` is the closest body other than the one this client drives. A refusal
is a finding and not a press: the click that reached nothing is one of the cases this op
exists to name.

The other reason is a body this client cannot reach, and that refusal carries the body the
caller named under `entity` rather than a `nearest`. `Minecraft.startUseItem` refuses an
out-of-range entity before it calls `interact`, and the server discards an out-of-reach
`use_entity` with no reply at all (`ServerGamePacketListenerImpl.handleInteract`), so the op
refuses instead of writing a frame no world reads: relayed and unanswered is what a broken
lane looks like, and an answer that produced one would make the owner's complaint unreadable
in the other direction. The distance in that sentence is the eye-to-box one the gate
compared, so it is smaller than the row's `distance` when the body stands lower or higher
than the player.

```json
{
  "ok": false,
  "error": "the nearest point of entity 27 is 12.2 blocks from the client's eye and its reach is 3.0, so the client's own use button would not press it",
  "inLevel": 13,
  "entity": {
    "id": 27,
    "type": "minecraft:sheep",
    "uuid": "ad375567-b611-48d9-a54e-73d3d7875b05",
    "name": "Sheep",
    "pos": { "x": 0.77, "y": -60.0, "z": 35.81 },
    "distance": 12.74,
    "local": false,
    "player": false,
    "skin": null
  }
}
```

Walk the client into reach (`move`), or press a nearer body.

### Where the frame went

The mod cannot answer this, and the two answers are different findings. `use_entity` is one
of the names the core logs on the line it forwards, so it has a line either way, and the two
lines are what separate the roles:

| The client | The front's record | What it means |
|---|---|---|
| drives the body | `serverboundAction`, `name: "use_entity"`, `attached: true` | the frame was relayed to the backend |
| spectates the body | `spectatorFrameDropped`, `name: "use_entity"` | the frame went nowhere by design (#269): a spectator drives nothing |

Read them from the front of the lane the client joined:

```bash
kubectl -n monoplayer-dev logs deploy/monoplayer --since 5m \
  | grep -E '"event":"(serverboundAction|spectatorFrameDropped)"' | grep use_entity
```

Silence is not a third answer. A frame the core refuses to forward reaches no
`serverboundAction`: some get their own line (`serverboundDropped` while a backend is
moving, `serverboundIgnored` when nothing is attached) and the rest are counted in the
heartbeat's `serverboundDroppedByName` without one line each. So read `frame` as the half
that says the client wrote it, and these two records as the half that says where it went. A
driver's pressed body with a silent backend is a fourth finding and a different ticket: the
frame was relayed and the server did nothing with it.

## What the crosshair is on (#1212)

`status` answers with `hit`, which is what `mc.hitResult` holds: the hit result the client draws
the crosshair from and the one its own use button reads. Nothing in this mod answered it until now,
and that is why a click on the server's NPC and a click on a plugin crate read the same from outside.
A click the client believes landed on nothing produces no frame at all, and the belief is this field.

`kind` is `entity`, `block`, or `miss`. The entity and block arms carry the row for that target,
and `point` is where the ray stopped: the point the use button would hand a frame.

```json
{
  "kind": "entity",
  "point": { "x": 1.27, "y": -59.35, "z": 19.22 },
  "entity": {
    "id": 27,
    "type": "minecraft:sheep",
    "name": "Sheep",
    "distance": 1.29,
    "inReach": true
  }
}
```

```json
{
  "kind": "block",
  "point": { "x": 0.51, "y": -59.06, "z": 3.98 },
  "block": { "pos": { "x": 0, "y": -60, "z": 4 }, "face": "up" }
}
```

```json
{ "kind": "miss", "point": { "x": 0.09, "y": -59.6, "z": 0.42 } }
```

An entity row's `distance` is the client's eye to the nearest point of that body's box, the
measurement the client's own reach predicate compares, and `inReach` is that predicate's answer.
`interact` quotes the same number, and neither is the feet-to-body `distance` an `entities` row
carries.

Three findings share one record. A `hit` beside a `screen` that is not `none` is a click a screen
could take first. A `miss` while the player describes a body in front of them is the client not
having that body under its crosshair. An `entity` with `inReach: true` and no frame in the front's
journal is a frame that went nowhere after the client wrote it, which is #1210's question rather than
this one, and the two records that answer it are in [Interacting with an entity](#interacting-with-an-entity-1210).

`mc.hitResult` is not cleared when the world is left: `Minecraft.pick` returns early with no level
or no player, so this answers with what the last world left behind. `level` and `player` in the same
payload are how a reader tells that. A miss arrives as a `BlockHitResult` whose type is MISS (the
client builds it with `BlockHitResult.miss`), so the type decides and never the class.

The op takes no argument and presses nothing: `hit` reads the crosshair, and `interact` is the op
that presses what it finds. **`interact`'s answer carries a `hit` of its own, and that one is a
point**: the place the frame it wrote landed. This one is an object with a kind, because the
question here is what the crosshair was on and not where a press landed.

## Observation mode (#1212)

The owner asked for this in these words: *"having it on observation mode where it's not for
controlling but debugging, and I could send observation log when I do my testing to review with the
service log"*. So the recorder reads the game and writes a file. It presses nothing, it takes no
argument but an interval, and **nothing arms it but a caller**: an unarmed client writes no log.

```bash
node tools/driver/driver-client.mjs watch start 500   # one record per 500 ms
node tools/driver/driver-client.mjs watch status
node tools/driver/driver-client.mjs watch stop
```

The word is spent twice in this repository: `GLOSSARY.md` calls the attaching player who watches
without control a watcher, and the product's own rung is `mise run observer:run`. This op is
neither. It is a recorder in the driver's namespace, it exists to be armed while a person debugs
their own client, and #1212 named it `watch`.

The mod owns the path, under the instance's own directory beside `minecraft/screenshots/`:
`minecraft/monoplayer-observation.jsonl`. A caller names the interval and never the file, because
a loopback client that named a path would choose where this process puts bytes. A `start` after a
`stop` appends, so a session nobody has sent yet is not truncated. A `start` while the recorder is
armed is refused.

An interval under 50 ms is refused rather than clamped. A sample is one read of the client's own
state, so an interval under a client tick buys nothing, and a recorder silently given another one
would answer about a session nobody asked for.

Every answer of the three actions is the same shape:

```json
{
  "armed": true,
  "file": "/home/bafbi/.local/share/PrismLauncher/instances/Fabulously Optimized(6)/minecraft/monoplayer-observation.jsonl",
  "intervalMs": 500,
  "startedAt": "2026-12-14T15:30:58.002Z",
  "stoppedAt": null,
  "stopped": null,
  "samples": 128,
  "bytes": 82048,
  "firstT": "2026-12-14T15:30:58.003Z",
  "lastT": "2026-12-14T15:32:01.502Z"
}
```

`armed` is the recorder and not the file: a session that was stopped has a file and is not writing
to it. `stopped` is why it disarmed itself when a caller did not, `bytes` or `io`, and null is
the ordinary case. `samples` counts the records this session wrote, and `bytes` is the whole file,
which is how a second session's answer says the log holds more than it wrote.

### One record per sample

The record is the `status` payload plus `t` and `entitiesNear`, and not a second field list: two
lists over one client state drift and nothing notices (#1210's own refactor). A reader who has read
`status` has read this.

```json
{
  "t": "2026-12-14T15:31:02.418Z",
  "attackDown": false,
  "useDown": false,
  "screen": "none",
  "screenTitle": null,
  "screenNarration": null,
  "level": true,
  "player": true,
  "connected": true,
  "server": "147.185.221.216:45251",
  "fps": 121,
  "name": "Bafbi",
  "health": 20.0,
  "food": 18,
  "yaw": 373.92236,
  "pitch": 5.3999443,
  "selectedSlot": 6,
  "pos": { "x": -20.61, "y": 99.0, "z": -2002.65 },
  "held": "empty",
  "dimension": "ResourceKey[minecraft:dimension / minecraft:overworld]",
  "loadedChunks": 349,
  "renderedSections": 0,
  "hit": {
    "kind": "entity",
    "point": { "x": -19.4, "y": 99.6, "z": -2000.1 },
    "entity": {
      "id": 27,
      "type": "minecraft:villager",
      "name": "Villager",
      "distance": 2.34,
      "inReach": true
    }
  },
  "entitiesNear": 3
}
```

`t` is the wall clock in ISO-8601 UTC, the clock every other log line in this repository writes, so
a session lines up with the proxy's journal by its own `t` and not by where it sits in a file. That
journal's records carry epoch milliseconds, so whoever joins the two files converts one side.
`entitiesNear` is how many bodies the client's level held within the same 64 blocks `entities`
reports by default: a count, not the sorted rows. `hit` is the field [above](#what-the-crosshair-is-on-1212).

`attackDown` and `useDown` are the client's own attack and use bindings, read on the same client
thread as everything else in the record (#1215): a record that says `useDown` with a `hit` of kind
`entity` and a `screen` of `none`, beside a front journal with no `use_entity`, is a right click the
client made and the lane did not see, in a session a person played. A tap shorter than the interval
is still missed, so the two fields narrow the gap and do not end it, and `--limits` prints the rest
of that boundary, whose one home is [src/driver/observation.js](../../src/driver/observation.js).

**The record is written whether or not there is a world, and whether or not a screen is up.** A
sample on a pause screen or a disconnect screen is the evidence for the first of the three causes,
so nothing here is skipped for being uninteresting.

### Reading a session

`tools/driver/observation.mjs` prints the file as one line per sample, so a session is read without
a JSON tool. The reader is [src/driver/observation.js](../../src/driver/observation.js), and it is
where the line format lives.

```bash
scp 'bafbi@nath.tail41e568.ts.net:~/.local/share/PrismLauncher/instances/Fabulously Optimized(6)/minecraft/monoplayer-observation.jsonl' .
node tools/driver/observation.mjs monoplayer-observation.jsonl
```

```
2026-12-14T15:31:02.418Z  none  minecraft:overworld  (-20.61, 99.00, -2002.65)  yaw 373.9  pitch 5.4  hp 20  food 18  held empty  buttons none  hit entity 27 minecraft:villager 2.34 blocks in reach  near 3  fps 121
```

`--raw` prints the records themselves, unchanged, for `tools/journal.mjs` or `jq`. `--limit <n>`
reads the last n samples. Run `--limits` before quoting a session. It prints what one record cannot
say, and that list has one home in [src/driver/observation.js](../../src/driver/observation.js).

## Menus and screenshots

The scenario can drive menus without touching the compositor: `screen` reads
the active screen (title, narration, buttons, and the disconnect/connection
reason when one is shown), `click Back to Game` presses a button by label, and
`pause` opens the pause menu. `screenshot` captures the live main render
target, so it works on pause, disconnect, and title screens even when the
window is unfocused — the driver owns screenshots; no Hyprland focus, window
activation, or grim involvement.

## Window name and desktop placement

The mod names the window `Monoplayer Gate B` instead of `Minecraft* 26.1.2`
(override with the JVM property `-Dgateb.window.title=...`). The window title
and the `gateb.*` property names are frozen: the operator's Hyprland rule reads
the title, so renaming either is a host-side change, not a repository rename. On
Wayland the title is also the app_id/class, so Hyprland can target only the
driver client:

```lua
o.window("Monoplayer Gate B", {
  workspace = "9 silent",
  no_initial_focus = true,
  focus_on_activate = false,
})
```

This keeps normal Minecraft windows untouched. Prism's console window is
separate; disable it per-instance (`OverrideConsole=true`,
`ShowConsole=false`) while Prism is closed if it should not appear at all.

## Validation

Validated on `nath` against Paper 26.1.2 build 74 on 2026-11-06: status, move,
look, break, place, screenshot, respawn, disconnect, and quit all passed, with
server-side block and position checks. On 2026-11-07, `screen`, `pause`,
`click`, and the unfocused pause-menu screenshot were validated live; the
client returned to play with `click Back to Game`. The driver-owned pause
screenshot was taken in that run, and its entry is [testdata/runs.md](../../testdata/runs.md).
See [docs/driver-validation.md](../../docs/driver-validation.md).

`interact` was taken on `nath` against the dev lane on 2026-12-09 (#1210), with the jar
`mise run driver:build` writes, installed into the instance
`gate-b-player-262-fabric-1210` and launched against the dev lane's front with the command
in [deploy/driver/README.md](../../deploy/driver/README.md).

The same op was pressed in both roles on that one lane, and the front's own records are what
separate them. The spectator came first, then a relaunch and the claim.

**As the spectator.** `clickAt 479 73` pressed the picker row
`paper.monoplayer-dev.svc.cluster.local:25565 - unclaimed` and `click Spectate` landed the
client in play at t+4s. `interact 27` answered `targeted: "id"`, `frame: "use_entity"`,
sheep 27 at 1.29 blocks. The front wrote, at 15:30:22, one record and no `serverboundAction`
(the fields that matter, the rest elided):

```json
{"event":"spectatorFrameDropped","channel":"holder-5","username":"Bafbi","state":"play","name":"use_entity"}
```

**As the driver.** A relaunch, `clickAt 479 73` and `click Claim` landed the body at t+6s.
`interact 27` answered the same shape for sheep 27 at 2.01 blocks, `hit` at
(-6.14, -59.35, 16.80), and the front wrote, twice at 15:31:02:

```json
{"event":"serverboundAction","name":"use_entity","attached":true}
```

The second is the crosshair form: with the body in reach and the client aimed at it,
`interact` with no id answered `targeted: "crosshair"` for the same sheep at 1.98 blocks.

That is the pair the op exists for: the client wrote the frame in both roles, and the lane's
own record says where it went. The heartbeat's `serverboundByName.use_entity` read 2 and
`spectatorDroppedByName.use_entity` read 2 beside them.

**The refusals.** `interact 27` while that sheep stood 12.74 blocks away answered
`the nearest point of entity 27 is 12.2 blocks from the client's eye and its reach is 3.0, so
the client's own use button would not press it`, with the body's row under `entity`. With no
id and the crosshair aimed at it, the answer was `no entity under the crosshair (yaw
-21.29334, pitch 0.0)` with `inLevel` 13 and that sheep under `nearest`. Neither wrote a
frame.

What this run does not say: what the backend did with the relayed frame. A sheep right-clicked
with an empty hand answers nothing visible, and the ticket's own boundary is that a relayed
frame and a silent backend is a different finding.

`attackDown` and `useDown` (#1215) were built and installed on `nath` on 2026-12-14 into
`Fabulously Optimized(6)`, over the jar #1214 left there, which is kept as
`monoplayer-driver.jar.bak-202612141822`. **No client has answered them yet.** The client running
at that moment had already loaded the previous class, so its `status` answers neither field, and the
client was neither relaunched nor stopped. After the owner's next relaunch, these four commands are
the proof, in order:

```bash
node tools/driver/driver-client.mjs status                # the payload carries both fields
node tools/driver/driver-client.mjs watch start 500       # then hold the right button and click
node tools/driver/driver-client.mjs watch stop
# copy the file off the host as Reading a session shows, then:
node tools/driver/observation.mjs monoplayer-observation.jsonl | grep 'buttons use'
```

What is proved without a client: `mise run check` and `mise run driver:build` both pass, the guard in
[test/driver/watch.test.js](../../test/driver/watch.test.js) holds the fields to the record this page
documents, and `javap` on the jar shows each field reading `KeyMapping.isDown()`.

## Safety

- Binds `127.0.0.1` only.
- One mixin (`Minecraft.createTitle`) only changes the window title.
- No mixins into `Connection`, login/play handlers, packet codecs, or Netty.
  `inject_player_info` reads no socket and swaps no handler: it decodes one
  caller-built frame with the client's own stream codec and hands the packet to
  the client's own listener, on the client thread. The mod still opens no
  outbound connection and changes nothing the client would otherwise do.
- `entities` iterates the level's entity collection on the client thread and
  returns what it holds. It reads no socket, swaps no handler, and touches no
  render target.
- No outbound network from the mod.
- Optional token: set `-Dgateb.driver.token=...` on the client JVM and
  `GATEB_DRIVER_TOKEN` on the client.
