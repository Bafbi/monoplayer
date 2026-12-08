# One entry per run: the date, the command, what it proved, and the ticket

> **Record, not documentation.** Taken 2026-11-05 to 2026-12-08 by the commands
> named on each entry. This page is the index of the runs this repo kept. It
> carries the four things history is ever asked for: the date, the command, what
> it proved, and the ticket or ladder row it answers. Every number those commands
> print belongs to the run, so none is copied here. Re-run the command to read
> one, and leave it off this page.

`testdata/` holds two pages: this index, and [the puppet's skin](skin-verdict.md),
which stays whole. The entry below gives the reason.

The eight run pages this index replaced are in git history, under the names they
were committed with (`spike-verdict.md`, `driver-verdict.md`,
`custody-verdict.md`, `live-attach-verdict.md`, `m4-verdict.md`,
`online-verdict.md`, `service-verdict.md` and `observer-verdict.md`). Each held
one run's numbers, and quoted reports that git does not carry. A gitignored
report is not a record. The commands write them under `testdata/` or
`.reports/`, and git carries neither. The run that wrote one is the thing to
re-run, rather than a figure to trust.

## 2026-11-05 — the frozen protocol spike

- **Command:** `mise run spike:report`, which runs `node src/spike/run.js`.
- **Proved:** an attaching protocol bot landed on the pose the previous bot left,
  and the backend leg stayed in play and never reconnected across the detach and
  the reattach. Each leg answered its own keep-alive, teleport and chunk-batch
  frames, the backend saw exactly the movement and block edits the client really
  sent, and chat was blocked in both directions.
- **Ticket:** no tracker ticket. The spike answered the ladder's own question and
  `src/spike/` is frozen. What it does not prove — a vanilla client,
  encryption, online mode, config-phase replay, the five-minute window — is in
  [the runbook](../docs/protocol-spike.md).

## 2026-11-06 and 2026-11-09 — the driver lane

- **Command:** `node src/driver/run.js --runs 2 --tunnel`, then
  `mise run driver:g0`, which runs the runs and then verifies what it wrote.
- **Proved:** consecutive driver runs passed on a real client, with movement,
  break and place checked on the server side. The operator's unmodded witness
  passed join, render, move, break, place, screenshot, disconnect and rejoin,
  each step backed by the server log or read back by RCON.
- **Ticket:** row `G0 — host readiness`. A G0 pass needs both reports and the
  witness, so `--verify-g0` alone is not the whole check. The runbook is
  [docs/driver-lane.md](../docs/driver-lane.md).

## 2026-11-07 — custody and the attach check

- **Command:** `node src/custody/cli.js` — `device-code`, `status --refresh`
  twice, `whitelist attach add` and `whitelist backend add` — beside
  `node src/custody/fixture-cli.js`, which served the attach check.
- **Proved:** the puppet was bootstrapped headlessly on a Switch/Nintendo title
  and stayed one account with one UUID across silent refreshes. The attach
  whitelist allowed the player and, with the entry removed, refused the same UUID
  before any login success and told the client the reason. The two whitelists
  named different accounts and the two UUIDs are distinct.
- **Ticket:** row `G1 — auth readiness`. The runbook is
  [docs/custody.md](../docs/custody.md).

## 2026-11-07 — the live attach

- **Command:** none of its own. The record names a topology: the Fabric driver
  client on `nath`, the front leg in online mode with `hasJoined`, and the gate
  Paper behind it, with `mise run check` recorded beside the run.
  `node src/driver/run.js` drives the same client shape.
- **Proved:** a real client attached through Monoplayer to a live Paper and
  played — render, move, give, break, place — then detached and reattached onto
  the same running session, with the world back and the backend never
  reconnecting. The run also found the core caching backend login-phase frames
  in the play join prefix and replaying `encryption_begin` as `add_entity`. The
  client rejected the frame. The core now ignores every frame state except
  `configuration` and `play`, and drops bundle delimiters while relaying the
  frames inside them.
- **Ticket:** row `B1 — Monoplayer live attach (direct Paper G0)`. The M4 row
  covers the Velocity topology, and identity separation is a later row.

## 2026-11-07 — Paper behind Velocity

- **Command:** a one-off `minecraft-protocol` script with the puppet's cache for
  the forwarding row, then the official client twice, once with the driver and
  once unmodded.
- **Proved:** modern forwarding carried the puppet's identity through Velocity to
  Paper, so the backend leg never reconnected across the whole attach. The
  official client then attached through Monoplayer and Velocity and played. The
  unmodded run stopped at `PARTIAL`: visual render, manual movement and manual
  reattach stayed pending. The F1–F6 fault rows never ran.
- **Ticket:** row `M4 — Paper 26.1.2 behind Velocity 4.3.1`. The fault rows are
  the B3 lane, and the plan is
  [docs/paper-behind-velocity.md](../docs/paper-behind-velocity.md).

## 2026-11-07 — the online rung

- **Command:** `mise run online`, which runs `node src/ladder/online.js` and
  writes `.reports/online-report.json`.
- **Proved:** a real Microsoft login attached through the front leg as the player
  while the puppet's session on the backend survived the detach and the reattach
  without reconnecting the backend. The deny row stayed `not_observed`, because no
  unwhitelisted Microsoft account is configured; the allow and deny pair belongs
  to the custody entry above.
- **Ticket:** the online rung. `src/ladder/online.js` declares the assertion ids
  and the run prints them, so this page names none.

## 2026-11-07 — the deployed service

- **Command:**
  `kubectl -n monoplayer logs deploy/monoplayer | grep '"event":"heartbeat"' | tail -1`,
  beside a vanilla Prism client on `nath`.
- **Proved:** the image running in the cluster held the puppet's session on a live
  public backend and served a vanilla client through the front leg, with no denial
  and no front kick. It proves the deployed front serves a vanilla client, not
  that the player could play: the movement and block-edit rows stayed open.
- **Ticket:** the deployed-front rung. No task re-runs it: `mise run verify:deploy`
  is the gate plus an image build, not this rung.

## 2026-11-10 — the server's view of the puppet

- **Command:** `mise run observer:run`, which writes
  `.reports/observer-report.json`, `.reports/observer-views.jsonl` and
  `.reports/observer-server.json`.
- **Proved:** a real Paper 26.2 sent the code-of-conduct gate, and the accept came
  back on the puppet's own connection. The same server saw the account behind the
  proxy with the brand, locale, view distance, main hand, skin parts and chat
  session of the client it claims to be. The resource pack is absent, and the
  reason comes from the server itself: that lane serves no pack.
- **Ticket:** [#21](https://github.com/Bafbi/monoplayer/issues/21), the
  server-side witness for the code-of-conduct accept, which until then rested on
  the loopback fake. [#17](https://github.com/Bafbi/monoplayer/issues/17) explains
  the baseline's brand, [#78](https://github.com/Bafbi/monoplayer/issues/78) the
  chat session, and [#22](https://github.com/Bafbi/monoplayer/issues/22) owns the
  kept-connection transfer path, which this row does not measure.

## 2026-11-10 — the puppet's skin, kept whole

Not folded into this page. [skin-verdict.md](skin-verdict.md) stays whole because
it is the only record that a 26.2 client accepts the skin shape. Comments in
`src/service/monoplayer.js`, `src/core/skin.js`, `src/legs/live-front.js` and
`src/ladder/loopback.js` cite it for that fact, and
[#1068](https://github.com/Bafbi/monoplayer/issues/1068) is the ticket that will
make it redundant.

- **Command:** `node src/driver/run.js --lane skin`, plus a dev-lane image of
  the branch for the product path.
- **Proved:** a 26.2 client accepts a `textures` property signed for a different
  profile UUID, attached to the human's own UUID, and accepts an unsigned copy
  too. With no injection the human's own body rendered a vanilla default skin
  rather than their account's.
- **Ticket:** [#1068](https://github.com/Bafbi/monoplayer/issues/1068).

## 2026-12-08 — the lane's memory across a transfer

- **Command:** `mise run heap -- <verb> <count>`, where the verbs are `transfer`,
  `watchers`, `channels`, `replay`, `pack` and `wirecheck`, from the commit that
  added the task (#1119). `transfer` and `watchers` are the pair the ticket asked
  for, one client against three.
- **Proved:** on the fake rig, the heap across a transfer returns to its baseline instead
  of ratcheting, with one client and with three channels, so neither the per-transfer leak
  nor the per-channel copy is a shape these paths have. A replayed frame carries the
  cache's buffer, so a channel cannot hold a copy of the terrain. **This does not explain
  the 505-517 MB death**: the rig never holds 505 MB, and two candidate shapes were tested
  and excluded rather than the cause found. What the run did find is a holder with no
  bound: a resource pack is kept verbatim, one entry per uuid, and only a `clear()` frees
  it, which a followed transfer skips (#1095, #1123). That reading is in `external` and not
  in `heapUsed`, which is why a heap curve alone would have missed it.
- **Ticket:** [#1119](https://github.com/Bafbi/monoplayer/issues/1119), and
  [#1121](https://github.com/Bafbi/monoplayer/issues/1121) for the front leg's connection
  registry, which the same measurement found.
