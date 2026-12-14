// The picker's dialog and its answer (#257).
//
// The picker is a dialog the front shows a joining client during the
// configuration phase, when no backend is connected. Two levels (#257, #266) and
// two clicks, and none of it is a socket. The front sends a dialog and reads a
// click back. The first level names a server, or leaves (#1013). The second names a
// verb on that server, or leaves (#1046).
//
// Where the pick rides. The vanilla answer frame is
//   Identifier id, lengthPrefixed(optional anonymous NBT) payload
// (net.minecraft.network.protocol.common.ServerboundCustomClickActionPacket).
// The dialog's own action type is `minecraft:dynamic/custom`, with fields `id`
// and optional `additions`, read out of ClientboundShowDialogPacket's codec in
// the 26.2 client. minecraft-data's packet shape omits the length prefix, so the
// library's own writer produces a frame a server misreads, and its reader
// misreads a frame a client sends with a payload. The id is the first field and
// survives both, so the pick rides in the id and never in `additions`. That
// decision was taken on the ticket (#257, first comment), and this module is
// where it is enforced: `readPickAction` parses the vanilla layout itself and
// reads nothing else.
//
// The dialog shape is Minecraft's own. `minecraft:multi_action` flattens
// CommonDialogData (title, can_close_with_escape, ...) beside `actions`,
// `exit_action` and `columns`, and each action button flattens CommonButtonData
// (`label`, `width`) beside `action`. The reference in this repository is the
// `minecraft:dialog` registry a real Paper 26.2 sends, which is inside the
// committed baseline (src/legs/configuration-baseline/26.2.json): its
// `exit_action` carries `label` and `width` inline, which is the same flattening.
import { decodeVarInt, encodeVarInt } from './client-settings.js'
import { CHANNEL_ROLES } from './channels.js'
import { claimRefusalText } from './claims.js'

export const PICK_NAMESPACE = 'monoplayer:pick'
// #1013: the picker's way out. Escape stays off (see `pickerDialog`), so the dialog
// carries an exit action instead, and the click it sends has an id of its own. One
// namespace per verb (#266) is extended to the level the pick lives at: a quit is told
// from a pick at the first field, and no server is named, because leaving names none.
export const PICK_QUIT_ID = 'monoplayer:quit'
// #1046: one label for one behaviour. Both levels' exits end the connection, so both say
// "Quit". "Back" would name a navigation — the client stays in the phase and reads the
// list again — which is a second behaviour with a record of its own, and a "Back" that
// ended the connection would be a control that lies about what it does.
const PICK_QUIT_LABEL = 'Quit'
// #266: the second level's verbs. One namespace per verb, not one namespace with
// the verb inside it. With the verb in the path (`monoplayer:pick/<slug>/claim`),
// `readPickAction` returns a pick of a server called `<slug>/claim`. The two levels
// are then told apart by splitting a slug. One namespace per verb keeps a level-one
// answer and a level-two answer distinguishable at the first field.
export const PICK_VERBS = ['claim', 'spectate', 'disconnect']
const VERB_NAMESPACE = 'monoplayer:'
const VERB_LABELS = { claim: 'Claim', spectate: 'Spectate', disconnect: 'Disconnect' }
export const PICK_DIALOG_TYPE = 'minecraft:multi_action'
export const PICK_ACTION_TYPE = 'minecraft:dynamic/custom'
// The configuration-state packet id of `custom_click_action`. The play state
// uses 0x44. The picker only ever runs in configuration.
const CONFIGURATION_CLICK_PACKET_ID = 0x08

// A resource location path segment, so a server label survives as an id: lower
// case, and nothing outside [a-z0-9/._-]. A host and port ("paper:25565") is not
// a legal identifier, so the id is a slug of it and the dialog's label carries
// the readable name.
export function pickSlug (name) {
  const raw = String(name ?? '').toLowerCase()
  const slug = raw.replace(/[^a-z0-9/._-]+/g, '_').replace(/^[._/-]+|[._/-]+$/g, '')
  return slug.length > 0 ? slug : 'server'
}

export function pickIdFor (name) {
  return PICK_NAMESPACE + '/' + pickSlug(name)
}

// #258: the address a row names. A row's name is the backend it points at
// ("paper:25565"), and a claim lands the client on that body, so the leg needs
// the address out of the label. The slug is lossy (the colon becomes `_` and a
// host keeps its case), so this reads the name and never the id. Null for a name
// that is not an address: a lane whose row cannot be dialled refuses the claim
// in words rather than dialling a host called "paper".
export function pickTarget (name) {
  const raw = String(name ?? '')
  const colon = raw.lastIndexOf(':')
  if (colon <= 0 || colon === raw.length - 1) return null
  // A bracketed IPv6 address is written the way a URL writes one and dialled the
  // way the socket layer takes one.
  const host = raw.startsWith('[') && raw.slice(0, colon).endsWith(']')
    ? raw.slice(1, colon - 1)
    : raw.slice(0, colon)
  const port = Number(raw.slice(colon + 1))
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  if (host.length === 0) return null
  return { host, port }
}

function textComponent (text) {
  return { type: 'string', value: String(text) }
}

// #1222: the words a row can say, in one place.
// A row's word is decided by `pickerRowForBody` below. Three pages and the driver's parser state the
// set again, and test/tooling/picker-states.test.js names each of them in one list. That list is read
// against this one, in both directions: a word here and missing from a surface is a finding, and a
// word a surface states and this list does not is a finding too.
//
// What the second direction costs: a row the front writes would read a word the parser cannot name,
// and the run that presses it reports "no button label holds ... with the state ...". That blames the
// lane, on a run that costs a gate lane and a real client, while nothing about the picker is wrong.
// test/core/picker.test.js holds this list to the words `pickerRowForBody` can emit. So adding a word
// is one edit here, one per surface the guard names, and each failure names the surface that lacks it.
export const PICKER_ROW_STATES = Object.freeze(['claimed', 'unclaimed', 'available', 'down', 'connecting'])

// One button per row. `rows` are { name, state, driver, spectators }, the picker's
// own vocabulary, declared in PICKER_ROW_STATES above: a claimed body
// names who is driving it, and a watched body names how many are watching it (#259).
// The first four words are #1209's: `down` says nothing can enter the row now, and a row a
// claim would dial says `available` rather than naming an unreachability the lane
// never measured. `connecting` is #1223's, and it is the one state a player waits out.
// `pickerRowForBody` is where a row's word is decided.
//
// The order is the order a player asks the questions: what is it, is anyone
// driving it, am I alone if I watch. A body nobody watches names no count, because
// ", 0 watching" is a sentence about a player who is not there.
export function pickerLabel (row) {
  const name = String(row?.name ?? 'server')
  // A row that states no state is a row nothing has measured, and the word for that is
  // the one a list hands over: `available` (#1209). Every row a lane offers is composed
  // by `pickerRowForBody` first, so this is the fallback and not a copy of the rule.
  const state = String(row?.state ?? 'available')
  const driver = row?.driver ? String(row.driver) : null
  const spectators = spectatorCount(row?.spectators)
  const driving = driver === null ? '' : ' (' + driver + ')'
  const watching = spectators === 0 ? '' : ', ' + spectators + ' watching'
  return name + ' - ' + state + driving + watching
}

// How many watch a body, as the lane counted them. One rule for the three places a
// count arrives from, so a label, a normalised row and a composed row cannot
// disagree about what a count is. A number that is not a count is nobody.
function spectatorCount (value) {
  return Number.isInteger(value) && value > 0 ? value : 0
}

// #815, #889: the one spelling for an address. A host holding a colon keeps its
// brackets, so the host and the port split back: `2001:db8::1:25565` has no place to
// split. A host the config already bracketed is not bracketed twice, so the rule is
// safe to call on its own output, and a host holding no colon reads as it always did.
//
// Exported because the records that print a dialled address are not all here, and a
// leg cannot import the service to reach a spelling (#889). Spelled twice, one address
// has two spellings in one lane's log and nothing notices (#815). pickTarget is the
// other half: it reads back what this writes.
export function addressName (host, port) {
  const written = host + ':' + port
  const target = pickTarget(written)
  // The bracket is the host's, so the host decides it whether or not the port is one a claim
  // would dial. #891: a config asking the OS for a port says 0, and its record still has to
  // split — `2001:db8::1:0` is the run-together shape this rule exists to remove. The host is
  // read back from the pair when the pair parses, and taken as it was given when it does not;
  // a port the rule cannot read has no canonical form, so it is written as it came.
  const named = target === null ? String(host) : target.host
  const bare = named.startsWith('[') && named.endsWith(']') ? named.slice(1, -1) : named
  const bracketed = bare.indexOf(':') === -1 ? bare : '[' + bare + ']'
  return bracketed + ':' + (target === null ? port : target.port)
}

// #265: the name a row is offered under is the canonical address its claim
// dials. A claim labels a body with pickSlug(row.name). The per-body state cache is
// keyed by pickSlug(host + ':' + port) of the dial (src/core/body-caches.js,
// src/service/monoplayer.js). A name that spells one address another way would
// give one server two body ids, and one body's state two caches. So a row is
// normalised here, where every row a lane offers is read.
function canonicalPickName (name) {
  const target = pickTarget(name)
  // A name that names no address is offered as it was written. The claim refuses
  // it in words, and rewriting it would be a guess at which server was meant.
  if (target === null) return String(name ?? '')
  // A bracketed IPv6 address is written the way a URL writes one, and the socket
  // layer takes the address without its brackets. The name keeps the brackets, so
  // it parses back to the address it dials.
  return addressName(target.host, target.port)
}

export function pickerRows (rows = []) {
  return rows.map(row => {
    // One name per row. The slug and the id are read from the name this row is
    // offered under, never from the one its lane handed over. A claim records the
    // slug, so a row whose slug came from another spelling is the split above.
    const name = canonicalPickName(row?.name ?? 'server')
    return {
      name,
      state: String(row?.state ?? 'available'),
      driver: row?.driver ? String(row.driver) : null,
      // #259: a row the lane knows nothing about watches nobody.
      spectators: spectatorCount(row?.spectators),
      slug: pickSlug(name),
      id: pickIdFor(name)
    }
  })
}

// #259: a row with what the lane knows about the body it names, composed where
// the rows are handed out. The state answers the question a player asks first: can I
// get in. A driver is a fact about an up body, so a claim on a body that is not up
// names nobody, and a row that reads `claimed` about a body nobody can enter would
// send the player into a refusal.
//
// #1209: three situations, not two, and `down` was the word for two of them. A row's
// session is the fact here, and the lane dials nothing before a claim does
// (src/service/monoplayer.js, `connectClaimedBody`: "this is the only place the puppet
// dials on a claim: with nobody claiming, nothing is connected"). So a body this lane
// holds no session on is a body a claim enters, and calling it `down` told the player
// the server was offline in exactly the state where claiming is the thing to do.
//
// A row therefore reads `available` unless something holds it, and two facts say so.
// `blocked`: a claim is recorded on this body, or this lane is already dialling it, so
// no click of a second player enters it (#295). `elsewhere`: this lane holds a body
// that is not this row, and `bodyAvailability` answers that one (src/core/
// body-availability.js, `one_body`), so the row and the claim read one rule for it.
// docs/product-core.md states the words.
//
// #1223: a body that is still coming up reads `connecting`, and `down` keeps its own meaning.
// `up` needs a warm cache and a state in `WATCHABLE` (src/service/monoplayer.js, `servedBody`), so
// `reconnecting`, `configuring`, `transferring` and a dial in flight are all "not up" — and every
// one of them was `down`, the word that tells a player to give up on the lane. What separates them
// is the fact `bodyAvailability` already answers for the claim. The body this lane has not let go
// of (`LETS_GO`) is the body it is bringing up, and a claim on that body is not refused: the lane
// carries on with it, so the player's move is to wait. `connecting` is the word the lane's own refusal already uses for the same fact
// (`spectateRefusalText`, `body_not_warm`: "still connecting"). A body the lane has let go of holds
// nothing, so a claim on it fails and its row is `down`.
//
// `comingUp` outranks `blocked` because a dial in flight and a reconnecting session both hold a
// claim. It does not outrank `up`: a body that is up is not coming up.
//
// A `down` row still names nobody: the claim that holds a body which is not up is a
// claim, not a driver. A `connecting` row names nobody for the same reason.
export function pickerRowForBody (row, { up = false, driver = null, blocked = false, spectators = 0, elsewhere = false, comingUp = false } = {}) {
  const named = up && typeof driver === 'string' && driver.length > 0 ? driver : null
  return {
    ...row,
    state: up
      ? (named === null ? 'unclaimed' : 'claimed')
      : (comingUp === true ? 'connecting' : (blocked === true || elsewhere === true ? 'down' : 'available')),
    driver: named,
    spectators: spectatorCount(spectators)
  }
}

// #265: the rows a picker lane offers, from the read of the allowed-server list.
// `read` is src/service/control.js's own answer: the servers, and the file that
// answered. A picker lane therefore offers the live file's list, the seed's when
// the live file cannot answer, and nothing when neither is configured. The row is
// the picker's vocabulary. Its name is the `host:port` a claim dials, because a
// claim lands the client on the address its row names. A row that names anything
// else can be offered and never entered.
export function pickerOfferedRows (read = null) {
  const list = typeof read === 'function' ? read() : null
  const servers = Array.isArray(list?.servers) ? list.servers : []
  return {
    source: typeof list?.source === 'string' ? list.source : 'none',
    // #315: why there is no list when there is none, so the offer's log line can name
    // what to edit. The picker passes the reason through and never invents one: a
    // reader that reports no reason leaves it null.
    reason: typeof list?.reason === 'string' ? list.reason : null,
    rows: servers.map(server => ({
      name: String(server?.host ?? '') + ':' + String(server?.port ?? ''),
      // The list names servers, not bodies: what a body is doing is the lane's
      // answer at the offer (src/legs/live-front.js, `pickerOffer`). Nothing has
      // dialled a listed server, and a claim is what dials one, so the row a list
      // hands over names a choice. #1209: it said `down`, which told a reader this
      // server was offline before anything had asked it anything.
      state: 'available',
      driver: null,
      spectators: 0
    }))
  }
}

// The dialog every level of the picker is, as the NBT the show_dialog frame carries.
// A level chooses its title and its buttons; the rest is the shape of a configuration
// dialog, and the exit is here rather than in a level (#1046). One builder, so a third
// level inherits the way out instead of remembering to add it — the dead end #1013
// closed one level up was a level that did not.
function multiActionDialog ({ title, buttons }) {
  return {
    type: 'compound',
    name: '',
    value: {
      type: { type: 'string', value: PICK_DIALOG_TYPE },
      title: textComponent(title),
      // A picker that Esc closes would leave the client in a configuration phase
      // with nothing on screen: the dialog is the whole phase here. The reason survives
      // #1013: the way out is a click this lane receives and acts on, never a screen
      // that closes itself and leaves the connection behind.
      can_close_with_escape: { type: 'byte', value: 0 },
      // One column: the allowed list is short, and a second column is a design
      // decision no ticket has made.
      columns: { type: 'int', value: 1 },
      actions: {
        type: 'list',
        value: { type: 'compound', value: buttons }
      },
      // #1013, #1046: the way out for a client that decides against everything the level
      // offers. `exit_action` is the same button type as an entry in `actions` (Paper's
      // `MultiActionType.exitAction` answers an `ActionButton`, whose `action` is
      // optional), so it flattens the way `actionButton` writes one, and the click it sends
      // names no server and no verb. A lane that did not write this field left such a client
      // with a verb it did not want or killing its client as the only moves.
      exit_action: { type: 'compound', value: actionButton(PICK_QUIT_LABEL, PICK_QUIT_ID) }
    }
  }
}

// The dialog as the NBT the show_dialog frame carries. Pure: the caller writes
// it, so a test can compare the tree without a socket.
export function pickerDialog ({ rows = [], title = 'Choose a server' } = {}) {
  // A list of compounds carries each element as the compound's own key map, not
  // as a { type, value } node: prismarine-nbt's list writer takes the element map
  // and writes each key. A wrapped element is written as an empty compound and
  // the wrapper's keys are left on the wire, which the client reads as a dialog
  // with no buttons.
  const buttons = pickerRows(rows).map(row => actionButton(pickerLabel(row), row.id))
  return multiActionDialog({ title, buttons })
}

// The packet params for a configuration-state show_dialog. The configuration
// field is a plain anonymousNbt, so the compound is the params' own value. The
// play state's field is a registry-entry holder with an inline branch named
// `data`, which is a different shape for a different state.
export function pickerDialogParams (options) {
  return { dialog: pickerDialog(options) }
}

// The identifier out of a serverbound `custom_click_action`, in the vanilla layout
// the client actually sends: packet id, then a length-prefixed identifier, then a
// length-prefixed optional tag this module never reads. Null for a frame that is
// not one, so no caller can mistake an unrelated click for an answer.
export function readActionId (buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 3) return null
  // The one VarInt reader in core (src/core/client-settings.js), so this parse
  // and the encoder that built the frame cannot drift.
  const id = decodeVarInt(buffer, 0)
  if (id === null || id.value !== CONFIGURATION_CLICK_PACKET_ID) return null
  const length = decodeVarInt(buffer, id.bytes)
  if (length === null || length.value === 0) return null
  const start = id.bytes + length.bytes
  const end = start + length.value
  if (end > buffer.length) return null
  try {
    return buffer.toString('utf8', start, end)
  } catch {
    return null
  }
}

// #1013, #1046: the way out, read once. Both dialogs carry the exit under one id, so the
// id alone says the client is leaving, and the one place that compares it is here. `click`
// asks this before either level's reader, so a click that leaves never reaches a reader
// that would make a malformed verb of it, and every level — including one added later —
// leaves by the answer this returns.
export function readQuitAction (buffer) {
  const identifier = readActionId(buffer)
  if (identifier === null || identifier !== PICK_QUIT_ID) return null
  return { id: identifier, slug: null, quit: true }
}

// Read the pick out of a serverbound `custom_click_action` frame. Returns null for
// a frame that is not one, so a caller cannot mistake an unrelated click for a pick.
//
// #1013: the picker's exit rides in this answer too, because it is a click on the same
// dialog. `quit` is the field that says the click leaves: a pick names the server in
// `slug`, and a quit names none. Every answer carries it, so a reader that forgets to look
// is reading `false` and never an absent fact. The exit's answer is the one reader's
// above, so the id is compared once for the whole module.
export function readPickAction (buffer) {
  const quit = readQuitAction(buffer)
  if (quit !== null) return quit
  const identifier = readActionId(buffer)
  if (identifier === null) return null
  if (!identifier.startsWith(PICK_NAMESPACE + '/')) return null
  const slug = identifier.slice(PICK_NAMESPACE.length + 1)
  if (slug.length === 0) return null
  return { id: identifier, slug, quit: false }
}

// #266: the second level. A clicked server opens its own dialog, and each button
// answers with a verb and the server it belongs to. The server is in the id, never
// in a connection's memory. The frame the client sends says which dialog it came
// from and which server it names. A leg that lost its state therefore cannot act on
// the wrong server, and nothing has to be kept in step between two clients.
export function verbIdFor (verb, name) {
  if (!PICK_VERBS.includes(verb)) {
    throw new TypeError('verb must be one of ' + PICK_VERBS.join(', ') + ', got ' + JSON.stringify(verb))
  }
  return VERB_NAMESPACE + verb + '/' + pickSlug(name)
}

// One button of a multi_action dialog: a label, a width, and one custom action on
// the id a click will carry. Both levels write their buttons through this, so the
// nested compound has one author. The element is a bare key map, for the reason
// recorded in `pickerDialog`.
function actionButton (label, id) {
  return {
    label: textComponent(label),
    width: { type: 'int', value: 200 },
    action: {
      type: 'compound',
      value: {
        type: { type: 'string', value: PICK_ACTION_TYPE },
        id: { type: 'string', value: id }
      }
    }
  }
}

// The chosen server's own dialog: claim, spectate, disconnect, or leave. The same
// builder as the picker's, so it carries the same exit (#1046), and its title is the
// words the picker's button carried for it.
export function serverDialog ({ server = {} } = {}) {
  const buttons = PICK_VERBS.map(verb => actionButton(VERB_LABELS[verb], verbIdFor(verb, server.name)))
  return multiActionDialog({ title: pickerLabel(server), buttons })
}

export function serverDialogParams (options) {
  return { dialog: serverDialog(options) }
}

// Read a click on a server's dialog. Unlike `readPickAction`, a refusal is a
// result, not a null. The ticket requires the client to be told what was wrong, and
// a sentence needs to know whether the verb was unknown, the id was someone else's,
// or a server was missing. `ok: true` is the only case a caller acts on.
export function readServerAction (buffer) {
  // #1046: the exit is a click on this dialog and it is not a verb, so the one reader that
  // decides it answers it. Read as a verb it was a verb called "quit" with no server, and
  // this reader said `malformed` of it: "the answer names no server", said of a player who
  // asked to leave. Its answer names no reason, because a reason is a word the refusal map
  // is keyed by, and leaving refuses nothing.
  const quit = readQuitAction(buffer)
  if (quit !== null) return { ok: false, quit: true, id: quit.id, verb: null, slug: null }
  const id = readActionId(buffer)
  if (id === null) return { ok: false, reason: 'not_a_click', id: null, verb: null, slug: null }
  if (!id.startsWith(VERB_NAMESPACE)) return { ok: false, reason: 'unknown_id', id, verb: null, slug: null }
  const rest = id.slice(VERB_NAMESPACE.length)
  const slash = rest.indexOf('/')
  if (slash < 0) return { ok: false, reason: 'malformed', id, verb: rest, slug: null }
  const verb = rest.slice(0, slash)
  const slug = rest.slice(slash + 1)
  if (verb.length === 0 || slug.length === 0) {
    return { ok: false, reason: 'malformed', id, verb, slug }
  }
  if (!PICK_VERBS.includes(verb)) return { ok: false, reason: 'unknown_verb', id, verb, slug }
  return { ok: true, reason: null, id, verb, slug }
}

// What is wrong with a refused click, as one sentence a log and a client can both
// carry. It names the id and the part that did not read.
export function serverActionProblemText (action) {
  const id = action?.id === null || action?.id === undefined ? 'the answer' : '"' + action.id + '"'
  switch (action?.reason) {
    case 'unknown_verb':
      return 'Monoplayer: the answer ' + id + ' names the verb "' + action.verb +
        '", which this dialog does not offer. It offers claim, spectate and disconnect, and Quit to leave.'
    case 'unknown_id':
      return 'Monoplayer: the answer ' + id + ' is not a Monoplayer action.'
    case 'malformed':
      return 'Monoplayer: the answer ' + id + ' names no server.'
    default:
      return 'Monoplayer: the answer is not a dialog click this lane can read.'
  }
}

// A verb this lane reads and cannot carry. `disconnect` is not one of them: since
// #261 it ends the body the frame names, and the client stays in the picker, so
// nothing here refuses it. `claim` is not one either: #267 records a claim where
// the client answers (src/core/claims.js), and its refusal has its own sentence
// there. `spectate` is the lane's since #269, and it has its own refusal below.
// What reaches here is a verb no lane offers yet.
export function verbRefusalText ({ verb = null, server = null } = {}) {
  const named = server === null ? 'that server' : server
  const asked = verb === null ? 'that' : verb
  return 'Monoplayer: ' + named + ' was asked for ' + asked + ', and this lane cannot carry a ' + asked + ' yet.'
}

// #259: the sentence a client gets when it asks to watch a body it cannot watch.
// Each reason asks the player for something different, so each gets its own
// sentence. Nothing is standing on that server yet, so claim it. This lane serves
// another body. The body is still coming up, so wait. The body is down, and a claim
// is what brings it back. A spectator is never told the body has no driver, because
// a body with no driver is watchable (#259).
export function spectateRefusalText ({ server = null, reason = null } = {}) {
  const named = server === null ? 'that server' : server
  switch (reason) {
    case 'no_body':
      return 'Monoplayer: nobody is on ' + named + ' yet, so there is nothing to watch. Claim it to drive it.'
    case 'body_not_served':
      return 'Monoplayer: this lane is not serving ' + named + '.'
    case 'body_not_warm':
      return 'Monoplayer: ' + named + ' is still connecting. Try watching it again in a moment.'
    case 'body_down':
      return 'Monoplayer: ' + named + ' is down, so there is nothing to watch. Claim it to bring it back.'
    case 'picker_off':
      return 'Monoplayer: ' + named + ' cannot be watched on this lane.'
    default:
      return 'Monoplayer: ' + named + ' cannot be watched right now.'
  }
}

// #261: the sentence a client gets when it asks to disconnect a body somebody
// holds. A disconnect is the one verb that acts on the body rather than on the
// client, so its refusal names the driver: the client can ask them, or wait for
// the claim to end with their connection. A claim with no name in it is named as
// another player rather than left blank, because a sentence with a hole in it
// reads as a bug in the lane.
export function disconnectRefusalText ({ server = null, driver = null } = {}) {
  const named = server === null ? 'that server' : server
  const who = typeof driver === 'string' && driver.length > 0 ? driver : 'another player'
  return 'Monoplayer: ' + named + ' is claimed by ' + who +
    ', so it cannot be disconnected. A body can only be disconnected while nobody claims it.'
}

// The frame the picker's answer rides in, built for the front's own tests and
// for the protocol bot that has to send it. Same bytes a vanilla client sends
// with no payload: the identifier, then a VarInt length of 1 and an END tag.
export function buildPickAnswer ({ name } = {}) {
  const identifier = Buffer.from(pickIdFor(name), 'utf8')
  const payload = Buffer.from([0])
  return Buffer.concat([
    Buffer.from([CONFIGURATION_CLICK_PACKET_ID]),
    encodeVarInt(identifier.length),
    identifier,
    encodeVarInt(payload.length),
    payload
  ])
}

// #1013: the sentence a client is given when it takes the picker's exit. It is not a
// refusal, so it asks nothing of the player and names no server: the client asked to
// leave and the lane did what it asked.
export function pickerQuitText () {
  return 'Monoplayer: you left the picker.'
}

// A pick naming a server the lane does not offer. The dialog on screen may be a
// moment older than the list, so the sentence says which id did not match rather
// than repeating the list.
export function pickUnknownText ({ id = null } = {}) {
  const named = id === null ? 'that answer' : '"' + id + '"'
  return 'Monoplayer: ' + named + ' names no server this lane offers.'
}

// #258: the list a client comes back to when the body it claimed did not let it
// in. The title names that body, so a failed landing is a choice the client can
// make again rather than a dialog nobody will read.
//
// #1015: five facts refuse a landing, and a player acts on each one differently. The
// lane has no free body, so the title names the server that body is on, and the player
// can go and end it. The dial never answered, so the player's next move is to check the
// server. The server answered and would not take the client in, so the machine is up and
// the join is what failed. The lane itself failed and the server was never asked, which
// is nobody's server's fault. The lane cannot touch the account yet (#1120), so it is
// still coming up and the server was never asked either. One title for all of them told a
// player with a working server in front of them that it was down, which sends them to
// debug the wrong machine.
//
// One reason, one family, in the map below, so a reason a caller starts returning fails
// the guard in test/tooling/claim-landing-title.test.js rather than falling into a
// sentence about a server that is answering. `on` is the address the lane's own body is
// on, and only the lane-limit family reads it.
export const CLAIM_LANDING_FAMILIES = Object.freeze({
  // The lane has no free body for this row: the session is on a body it has not let go
  // of, so the row's server was never asked.
  one_body: 'lane_limit',
  session_busy: 'lane_limit',
  // The dial never opened a session: no answer, a refused socket, a name that is not an
  // address, or a name whose SRV record an operator has to fix.
  connect_failed: 'dial',
  target_refused: 'dial',
  srv_unresolved: 'dial',
  no_target: 'dial',
  no_address: 'dial',
  // The lane's own custody writer lock refused the dial (#1120). It is the lane's
  // account, not the server the player picked, and the lane holds the lock while it
  // brings that account up — so the player reads that the lane is not ready yet.
  custody_busy: 'starting',
  // The session opened and the client could not be put into the body. This is the one
  // family whose sentence says the machine answered, which is the whole point of it.
  body_not_warm: 'answered',
  no_cached_configuration: 'answered',
  // The lane failed, and the server was not asked. A player reads that this is not about
  // their server, and the operator reads the record: no landing function wired, a clock
  // that could not wait, a landing that threw.
  no_lander: 'lane',
  no_wait: 'lane',
  landing_threw: 'lane',
  landing_rejected: 'lane',
  no_answer: 'lane',
  body_unreachable: 'lane',
  picker_off: 'lane'
})

export function claimRestoreTitle ({ server = null, reason = null, on = null } = {}) {
  const named = server === null ? 'that server' : server
  switch (CLAIM_LANDING_FAMILIES[reason] ?? null) {
    case 'lane_limit':
      // The lane's own body, named when there is one. A lane that is busy with no body to
      // name says that instead of inventing another server.
      return on === null || on === undefined
        ? 'Choose a server - this lane is busy, so it cannot serve ' + named + ' yet'
        : 'Choose a server - this lane is serving ' + on + ', so it cannot serve ' + named + ' yet'
    case 'answered':
      return 'Choose a server - the server at ' + named + ' answered and could not be entered'
    case 'lane':
      return 'Choose a server - this lane could not join ' + named
    case 'starting':
      // #1120: the lane cannot touch the account yet. It is coming up, and the server
      // the player picked was never asked. No "yet": the same family covers a lock the
      // rule refuses to prove stale, which a wait alone does not clear.
      return 'Choose a server - this lane is starting up, so ' + named + ' is not ready'
    default:
      // A dial that never opened a session: answered nothing, refused the socket, or
      // named no address. They are one fact to the player.
      return 'Choose a server - ' + named + ' did not answer'
  }
}

// #258: the sentence a client gets when its claim was granted and the body could
// not be entered. The one case the client is ended rather than offered the list
// again is a body that answered every frame and then refused the finish.
export function claimFailureText ({ server = null } = {}) {
  const named = server === null ? 'that server' : server
  return 'Monoplayer: ' + named + ' accepted the connection and could not be entered.'
}

// #315: what the client is told when the lane has no server to offer it. The client
// clicked nothing, so the sentence is about the lane. "That server could not be
// offered" named a choice nobody made, and a choice it cannot make again.
//
// One sentence for every empty state, because the fix is never the client's. An
// operator reads which of the five states it was on the offer's log line
// (src/service/control.js), and a player can do nothing with that.
export function pickEmptyText () {
  return 'Monoplayer: this lane is not offering any server to join.'
}

// What the client is told when a dialog could not be written. A pick that names an
// offered server opens that server's dialog (#266), and a claim on it dials that
// body (#258), so neither of those is what this sentence is for. It is for a lane
// that cannot show the list at all, and the servers exist: none of them reached the
// client. A named server keeps its own sentence, because then one row is the one
// that failed.
export function pickRefusalText ({ server = null } = {}) {
  if (server === null) return 'Monoplayer: this lane could not show its server list.'
  return 'Monoplayer: ' + server + ' could not be offered on this lane.'
}

// ---- #595: the picker's decisions, as a value ----

// The front leg holds the socket, the dialog bytes and the writes. What it should
// not hold is the answer to three questions, each of which was reachable only
// through a real connection: what a row reads as, what a click means, and which
// sentence a refusal gets.
//
//   offer: each row, composed from the body this lane is serving, the claims it
//          holds and the channels it opened.
//   click: a pick, a verb, a refusal, or a frame that is not this dialog's.
//   refuse: the sentence a refusal gets, from the verb that was answered and the
//          reason the board decided.
//
// The ports are the two boards the answer reads, `claims` and `channels`, and they
// are held for the caller's lifetime, the way `createTransfer` holds a session and a
// cache (src/core/transfer.js). The facts that change per call are arguments: the
// rows an offer was read from, and the body the session is serving. Nothing here
// writes, logs, counts, opens a channel or reads a clock; every landing is still the
// leg's own, and this module only decides.
//
// A lane that serves no picker passes neither port, and the board answers every row
// as a body nobody holds and nobody watches.
export function createPickerBoard ({ claims = null, channels = null } = {}) {
  // A port is the board itself, never a copy of it: a copy is what drifts from the
  // claim the leg records and the channel it opened.
  if (claims !== null && typeof claims?.claimOn !== 'function') {
    throw new TypeError('createPickerBoard requires a claims board that answers claimOn(body)')
  }
  if (channels !== null && typeof channels?.on !== 'function') {
    throw new TypeError('createPickerBoard requires a channels board that answers on(body)')
  }

  // #316: a row is what this lane can offer, not what it has dialled. A body whose
  // claim is held but which is not up reads `down`, and names nobody, because a
  // claim outlives a dial that failed (#295) and a row that reads `claimed` about a
  // body nobody can enter sends the player into a refusal. A claim on an up body is
  // the one fact that makes a row `claimed`, and a watcher is a spectator channel,
  // never a driver's.
  //
  // #1209: `up` is the session's answer about this row's body, and `holds` is the
  // service's answer about a body this lane cannot give up (`bodyServed` in
  // src/service/monoplayer.js, read from `bodyAvailability`). A row this lane holds
  // nothing on is `available`, because a claim is what dials it, and a row the lane
  // would refuse that claim over is `down`. The facts are `served`'s and the two
  // ports'; nothing here decides a fact the caller already owns.
  //
  // #1223: `coming` is the body the lane is bringing up. The row it names reads `connecting`
  // rather than `down`, because a claim on that body is not refused: the dial in flight, and
  // the retry a fault armed, are both this fact. It is not the same value as `holds`: `holds`
  // answers whether a claim for another row can be dialled now, which is false while the
  // faulted body's own socket is closed, and the row being brought up is still coming up then.
  function offer ({ rows = [], served = null } = {}) {
    return pickerRows(rows ?? []).map(row => {
      const claim = claims === null ? null : claims.claimOn(row.slug)
      const watching = channels === null ? [] : (channels.on(row.slug) ?? [])
      const spectators = watching.filter(channel => channel.role === CHANNEL_ROLES.SPECTATOR).length
      const holds = typeof served?.holds === 'string' ? served.holds : null
      const coming = typeof served?.coming === 'string' ? served.coming : null
      const onBody = served !== null && served.body === row.slug
      const up = onBody && served.up === true
      // One body per session: a row this lane is not on, while it holds a body it
      // cannot give up, has nothing that enters it now.
      const elsewhere = holds !== null && holds !== row.slug
      // The claim this board holds, or the dial the service is already waiting on for
      // this row: either way the row is not one a second click enters.
      const blocked = claim !== null || holds === row.slug
      return pickerRowForBody(row, {
        up,
        driver: claim === null ? null : claim.name,
        blocked,
        spectators,
        elsewhere,
        comingUp: coming === row.slug
      })
    })
  }

  // #266: one click on a dialog this lane authored, at either level. The level is
  // the id's namespace, not a connection's memory, so the frame alone says which
  // dialog it answers and nothing has to be kept in step between two clients.
  //
  // The pick is read before the verb: the two levels are told apart by the
  // namespace, and a level-one answer read as a verb is an unknown verb.
  //
  // The order the leg's socket function used to hold is here, as the answer: a body
  // nobody holds is the act, and a claimed body refuses a disconnect before the act
  // is reached (#261). A row the offer does not name is refused at whichever level
  // the click came from, and the answer says which, so the leg answers a stale pick
  // with the pick's words and a stale verb with the verb's.
  function click ({ buffer = null, rows = [] } = {}) {
    const offered = pickerRows(rows ?? [])
    // #1013, #1046: one place decides that a click leaves, and it runs before the verb
    // split. Both dialogs carry the exit, under one id, so the id alone says the client is
    // leaving: no level, no server, and no lookup in the offer — the client leaves whatever
    // list the dialog was drawn from, including one that emptied while it was open. Every
    // level's click reaches this same answer, so a level added later leaves by this path
    // and never by a second one of its own.
    const quitting = readQuitAction(buffer)
    if (quitting !== null) return { kind: 'quit', level: null, id: quitting.id }
    const pick = readPickAction(buffer)
    if (pick !== null) {
      const row = offered.find(candidate => candidate.slug === pick.slug) ?? null
      if (row === null) return refusal({ id: pick.id, slug: pick.slug, reason: 'unknown_server', level: 'pick' })
      return { kind: 'pick', level: 'pick', id: pick.id, slug: pick.slug, row }
    }
    const action = readServerAction(buffer)
    if (action.ok === true) {
      const row = offered.find(candidate => candidate.slug === action.slug) ?? null
      if (row === null) {
        return refusal({ id: action.id, verb: action.verb, slug: action.slug, reason: 'unknown_server', level: 'verb' })
      }
      // #261: a disconnect acts on a body, so a claim is what stands in the way. The
      // claim is answered with the answer rather than turned into a refusal here,
      // because the leg records the verb before it answers it, and a refused
      // disconnect is still a verb the lane was asked for. `held` is the claim that
      // will refuse it, and null for every other click.
      const held = action.verb === 'disconnect' && claims !== null ? claims.claimOn(row.slug) : null
      return { kind: 'verb', level: 'verb', id: action.id, verb: action.verb, slug: action.slug, row, held }
    }
    if (action.reason === 'not_a_click') {
      // Not a click this dialog can read at all: another packet's bytes, or a frame
      // from another state. The dialog stays on screen, so the client can still
      // choose (#257).
      return { kind: 'ignore', level: null, reason: 'not_a_pick', id: null }
    }
    // Ours to read and it did not read, so the client is told what was wrong.
    return refusal({ id: action.id, verb: action.verb, slug: action.slug, reason: action.reason })
  }

  // #542: the sentence a refusal gets, chosen in one place. The verb that was
  // answered knows its family: a claim names who holds the body, a disconnect names
  // its driver, a Spectate names what to do about the body. A verb no lane carries
  // is refused in words that name it. A click that never named a verb is refused by
  // its own reason: the part of the id that did not read, or the lane's inability to
  // show a list at all (#315).
  //
  // The three reasons a Spectate is refused with after the body's answer allowed it
  // (#435) reach the Spectate family here, and #542 is the ticket that gives each
  // one its own sentence. This dispatch is where that lands.
  function refuse ({ verb = null, reason = null, server = null, driver = null, holder = null, claimed = null, id = null } = {}) {
    // A click this lane could not read is refused in words about the id, whatever
    // verb a fragment of it looked like.
    if (reason === 'unknown_id' || reason === 'malformed' || reason === 'unknown_verb') {
      return serverActionProblemText({ reason, id, verb })
    }
    // A server this lane does not offer is refused in the same sentence at either
    // level, whatever verb the frame named: the dialog on screen is older than the
    // list, and no claim or disconnect on it happened.
    if (reason === 'unknown_server') return pickUnknownText({ id })
    // A verb this lane does not carry is refused in words that name it, and that is
    // the only sentence this branch gives: a click that did not read never reaches it,
    // because its reason is answered above.
    if (verb !== null && !PICK_VERBS.includes(verb)) return verbRefusalText({ verb, server })
    switch (verb) {
      case 'claim':
        // #708: a claim this lane granted and could not land is not a contention, so it
        // is not `claimRefusalText`'s. The sentence is the one this module already owns
        // for that case (#258), and the reason is the word the Spectate landing refuses
        // the same failed write with (#435); the leg counts it once, in `refuseAndCount`.
        if (reason === 'finish_failed') return claimFailureText({ server })
        return claimRefusalText({ reason, server, holder, claimed })
      case 'spectate':
        return spectateRefusalText({ server, reason })
      // One refusal, one sentence: a disconnect is refused by a claim and by nothing
      // else, so this family does not switch on the reason.
      case 'disconnect':
        return disconnectRefusalText({ server, driver })
    }
    switch (reason) {
      // #315: the client clicked nothing, so a lane with nothing to offer speaks
      // about itself. #670: the leg counts this one, because a client it ends is a
      // client the refusal map answers for, whether the lane turned a request down or
      // had nothing to give. This module names the sentence and counts nothing.
      case 'empty_offer':
        return pickEmptyText()
      case 'picker_unavailable':
        return pickRefusalText({ server })
      default:
        return serverActionProblemText({ reason, id, verb })
    }
  }

  // Every refusal the board names, in one shape: the reason, the level it came
  // from, and the facts its sentence needs.
  function refusal ({ id = null, verb = null, slug = null, row = null, reason = null, level = null }) {
    return { kind: 'refuse', level, id, verb, slug, row, reason }
  }

  return { offer, click, refuse }
}
