<div align="center">

<img src="https://raw.githubusercontent.com/NELKIO/hostless/main/docs/assets/logo.svg" width="120" alt="hostless logo">

# hostless

**Multiplayer for static sites with built-in relay fallback.**

WebRTC when it works · public relays when it doesn't · resumable matches · progress on every device — and no server of your own.

**English** | [Русский](README.ru.md)

[![CI](https://img.shields.io/github/actions/workflow/status/NELKIO/hostless/ci.yml?branch=main&label=CI&logo=github)](https://github.com/NELKIO/hostless/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/hostless?color=cb3837&logo=npm)](https://www.npmjs.com/package/hostless)
[![downloads](https://img.shields.io/npm/dm/hostless?color=blue)](https://www.npmjs.com/package/hostless)
[![tests](https://img.shields.io/badge/tests-unit%20%2B%20integration%20%2B%20e2e-brightgreen)](docs/testing.md)
[![license](https://img.shields.io/github/license/NELKIO/hostless?color=lightgrey)](LICENSE)
[![stars](https://img.shields.io/github/stars/NELKIO/hostless?style=flat&color=yellow)](https://github.com/NELKIO/hostless/stargazers)

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![WebRTC](https://img.shields.io/badge/WebRTC-333333?style=for-the-badge&logo=webrtc&logoColor=white)](https://webrtc.org/)
[![Nostr](https://img.shields.io/badge/Nostr-8E44AD?style=for-the-badge&logo=data:image/svg%2bxml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZmlsbD0iI2ZmZiIgZD0iTTEzIDIgNCAxNGg2bC0xIDggOS0xMmgtNmwxLTh6Ii8+PC9zdmc+)](https://nostr.com/)
[![MQTT](https://img.shields.io/badge/MQTT-660066?style=for-the-badge&logo=mqtt&logoColor=white)](https://mqtt.org/)
[![GitHub Pages](https://img.shields.io/badge/GitHub_Pages-222222?style=for-the-badge&logo=githubpages&logoColor=white)](https://pages.github.com/)

[**Live demos**](https://nelkio.github.io/hostless/) · [Docs](docs/architecture.md) · [npm](https://www.npmjs.com/package/hostless) · [For AI agents](AGENTS.md)

</div>

<br>

<p align="center">
  <img src="https://raw.githubusercontent.com/NELKIO/hostless/main/docs/assets/paths.svg" width="760" alt="Player A and player B linked over WebRTC, Nostr relays and MQTT brokers at the same time">
</p>

## Why hostless

You built a browser game on GitHub Pages. Now you want friends to play it together — and you do not
want a server, a database, accounts or a monthly bill. WebRTC alone gets you halfway: symmetric NATs, VPNs,
corporate Wi‑Fi and some mobile carriers can block direct connections. And a reload still needs a way to restore the game.

hostless is the other half, extracted from three games played across countries over flaky networks:

<table>
<tr>
<td width="50%" valign="top">

🛰️ **When WebRTC is unavailable**<br>
If the direct channel never opens or stops responding, messages can travel via public Nostr relays and MQTT brokers without a TURN server.

</td>
<td width="50%" valign="top">

🧱 **On unreliable networks**<br>
Sequence numbers, selective acknowledgements, retries over available paths, congestion control and replacement of stalled Nostr sockets.

</td>
</tr>
<tr>
<td width="50%" valign="top">

💾 **Resume a match**<br>
With a persistent seat, TurnMatch journals each signed move *before* sending it. Reload to recover the player's identity and history.

</td>
<td width="50%" valign="top">

📬 **Catch up after leaving**<br>
If a relay stored and retained the final history in its mailbox, a returning player can fetch and verify it even after everyone else has left.

</td>
</tr>
<tr>
<td width="50%" valign="top">

🔄 **Progress on every device**<br>
Devices linked with a shared key exchange an encrypted CRDT document over Nostr. The `ledger` counter adds progress across devices without counting the same update twice.

</td>
<td width="50%" valign="top">

🔐 **Encryption and signatures**<br>
Players encrypt data with pairwise keys. Relays and brokers see topics, sizes, timing and both peer IDs in plaintext DATA headers. They can correlate who talks to whom across reloads of the same persistent seat.

</td>
</tr>
</table>

## Contents

[Install](#install) · [A complete game](#a-complete-turn-based-game) · [What happens when…](#what-happens-when) ·
[Sessions](#three-kinds-of-sessions) · [Device sync](#progress-on-every-device) · [How it works](#how-it-works) ·
[Compared to](#compared-to) · [Quality](#quality) · [Limits](#limits)

## Install

```sh
npm i hostless
```

No build step? Import the browser bundle (Trystero, used for WebRTC, loads lazily on first use):

```html
<script type="module">
  import { createTurnMatch } from 'https://cdn.jsdelivr.net/npm/hostless/dist/browser/hostless.js';
</script>
```

## A complete turn-based game

Supply a `board` element with cells marked `data-cell="0"` through `"8"` and a `render(state, myTurn)`
function. `state` can be `null` in the lobby.

```js
import { createTurnMatch, newRoomCode, parseRoomCode, parseHostHint, inviteLink, savedRole } from 'hostless';

// 1. Your rules: four pure functions. hostless runs them on every device and verifies each move.
const ticTacToe = {
  setup: (lineups, { seed }) => ({ board: Array(9).fill(null), next: parseInt(seed[0], 16) % 2 }),
  turn: (s) => (s.winner != null || s.board.every((c) => c !== null) ? null : s.next),
  apply: (s, seat, cell) => {
    if (!Number.isInteger(cell) || s.board[cell] !== null) return null; // illegal → rejected everywhere
    const board = s.board.with(cell, seat);
    const won = [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]].some((l) => l.every((i) => board[i] === seat));
    return { board, next: 1 - seat, winner: won ? seat : null };
  },
  result: (s) => (s.winner != null ? { winner: s.winner } : s.board.every((c) => c !== null) ? { winner: null, draw: true } : null),
};

// 2. A room: the creator hosts, the link joins.
const joining = parseRoomCode(location.href);
const code = joining ?? newRoomCode();
const app = { id: 'my-tic-tac-toe', protocol: 1 };
const host = parseHostHint(location.href);
const role = joining ? savedRole(app.id, code, { host }) ?? 'guest' : 'host';
const match = await createTurnMatch({
  app, code, role, host, engine: ticTacToe,
});
match.room.on('incompatible', () => alert('Game versions differ. Please refresh.'));
if (role === 'host') {
  const link = inviteLink(code, { host: match.room.peerId });
  history.replaceState(history.state, '', link);
  console.log('Invite:', link);
}
if (match.phase === 'lobby') match.ready({ name: 'Ann' });

// 3. Play.
match.on('change', () => render(match.state, match.myTurn));
render(match.state, match.myTurn);
match.on('result', (r) => alert(r.draw ? 'Draw' : r.winner === match.mySeat ? 'You won' : 'You lost'));
board.onclick = (e) => {
  const cell = e.target.dataset.cell;
  if (cell != null && !match.move(Number(cell))) console.warn('Move rejected');
};
```

To resume, reopen the same link in the same browser. Check `match.seat?.persistent`: without working
storage and Web Locks, the seat lives only in memory. `savedRole` looks for a `TurnMatch` seat by
default; for `HostAuthority` use `savedRole(app.id, code, { session: 'authority', host })`.
For both, the `host` hint from a trusted invite restricts host recovery to a matching identity.
Pass it to the session factory for both roles. A host whose saved identity cannot be recovered
gets `HostlessError` with code `host-mismatch`, not a replacement identity.

**A room code is an invitation.** Pinning the host restricts which signed match header a guest
accepts, not who enters the lobby. Everyone in the room can see `ready(...)` lineups: keep secrets
out of them. Anyone with the code can also decrypt mailbox histories.

**Bump `app.protocol` whenever the rules or wire format change.** TurnMatch compares initial state
signatures, not the rules themselves. On a protocol mismatch the room emits `incompatible`;
your listener supplies the refresh prompt. The session factories reject saved journals tagged with a
different protocol (`protocol-mismatch`). Pre-0.3 journals lack this tag and are assumed compatible;
use a new `app.id` (for example `my-tic-tac-toe-v2`) if those saves cannot be replayed safely.

### Local tabs only

`paths` and `nostr.relays` do not configure the TurnMatch mailbox: even with `paths: ['direct']`
it defaults to public Nostr storage. Set `mailboxRelays` for private storage or `mailbox: false`
to disable it. WebRTC has separate signaling and STUN servers, also public by default.
For two same-origin tabs without external connections, replace the `role` declaration and
`createTurnMatch` call above. Create the room in one tab and open the invite link in the other.
Choose roles explicitly because both tabs share storage:

```js
const role = joining ? 'guest' : 'host';
const match = await createTurnMatch({
  app, code, role, host, engine: ticTacToe, paths: ['broadcast'], mailbox: false,
});
```

## What happens when…

| situation | what hostless does |
|---|---|
| the direct channel is healthy | prefers it for data; relays can still carry control traffic |
| WebRTC cannot connect | uses reachable Nostr relays and MQTT brokers |
| the direct channel falls silent | after a timeout, retries unacknowledged segments over available paths within the congestion window |
| a Nostr socket stalls | watches for missing `OK` replies and tries to replace the socket |
| a Nostr relay refuses or repeatedly rate-limits | can drop it for this session and start a standby if available |
| messages are lost, duplicated or reordered | reliable mode retries, orders and deduplicates messages within one peer link, not across restarts |
| the player reloads | with a persistent seat, TurnMatch verifies the journal and can request missing moves from peers |
| two tabs open the same seat | with Web Locks, the second gets a `seat-busy` error |
| storage stops accepting writes | on a persistent seat, `match.move()` returns `false` rather than sending a move it cannot journal |
| the opponent leaves | TurnMatch can fetch and verify a final history from the mailbox; publication and retrieval are best effort |
| the other player has a different `app.protocol` | the room refuses the link and reports the mismatch |

## Three kinds of sessions

| | for | how |
|---|---|---|
| **`TurnMatch`** | chess, duels, tic-tac-toe | 2–N seats, deterministic engine on every device, signed moves, write-ahead journal, restore, mailbox |
| **`Replica`** | co-op boards, shared canvases, lists | signed op log, per-author ordering, exchange of missing ops, shared total order for the same set of ops, cached fold |
| **`HostAuthority`** | host-controlled games with public state and actions | the host validates every action; guests keep a shadow copy and verify by hash |

For a shared canvas, give everyone the same `code`. When players paint the same pixel concurrently,
updates can arrive in different orders. Clear and replay `canvas.ordered()` on every `change`,
including local pushes. Here `ctx` is the 2D context of a 32 × 32 canvas.

```js
import { createReplica } from 'hostless';

const inside = (n) => Number.isInteger(n) && n >= 0 && n < 32;
const canvas = await createReplica({
  app: { id: 'paint', protocol: 1 }, code,
  validate: (p) => inside(p?.x) && inside(p.y) && ['red', 'blue'].includes(p.color),
});
function redraw() {
  ctx.clearRect(0, 0, 32, 32);
  for (const { op } of canvas.ordered()) {
    ctx.fillStyle = op.color;
    ctx.fillRect(op.x, op.y, 1, 1);
  }
}
canvas.on('change', redraw);
redraw();
if (!canvas.push({ x: 3, y: 7, color: 'red' })) console.warn('Stroke rejected');
```

### Messages and receipts

A chat needs only a room. Use the same `app` and `code` on both sides. Wait for a peer first:
`broadcast` counts peers for whom the message was queued, not people who read it.

```js
import { joinRoom } from 'hostless';

const room = await joinRoom({ app, code });
const chat = room.channel('chat');
chat.on(({ peer, data }) => console.log(peer, data));
const peer = await room.waitForPeer();
if (chat.broadcast('Hello everyone!') === 0) console.warn('Message not queued for any peer');
const receipt = await chat.sendConfirmed(peer.id, 'Play a game?', { timeoutMs: 3000 });
if (receipt !== 'acked') console.warn('No confirmation:', receipt);
const stats = room.linkStats(peer.id);
if (stats) console.log(stats.queued, stats.retransmits);
```

`chat.sendConfirmed` and `room.sendConfirmed` return `'acked'` when the peer's transport has
acknowledged all segments of this message. It does not mean the app processed or stored the data.
Other results: `'refused'`, `'disconnected'`, `'closed'`, `'timeout'`, `'aborted'`.
**Timeout or abort stops the wait, not transmission of an already queued message.** Retrying can
create duplicates. `linkStats` returns a snapshot of link counters (`queued` counts outstanding
segments, `retransmits` counts retries) or `null` if there is no link.

## Progress on every device

`createDeviceSync` and `createPublicStats` take a string `app` ID, not the `{ id, protocol }` object
used by rooms. Here `save` is your game document (initially `{ xp: {} }`) and `persist` updates and
saves it. `merge` must be commutative, associative and idempotent.

```js
import { createDeviceSync, DeviceSync, ledger, deviceId } from 'hostless';

const me = deviceId('my-game');
const sync = createDeviceSync({
  app: 'my-game',
  store: { read: () => save, write: (next) => persist(next) },
  merge: (local, remotes) => ({ xp: remotes.reduce((l, r) => ledger.merge(l, r.xp), local.xp) }),
});
// First device only. On another device pass the original key or #sync=KEY link instead.
if (!sync.key && !(await sync.link(DeviceSync.newKey(), null)).ok) throw Error('Could not link');
await persist({ xp: ledger.record(save.xp, me, { xp: 120 }) }); // persist also updates save
await sync.syncNow();
```

Check `sync.status.state` after syncing. Keep the key private: it grants full access to the document.
Sync and stats have their own `relays` lists, public by default.

**`PublicStats`** lets browsers publish their own numbers and anyone sum the available reports.
**`checkNetwork()`** tests which relays are reachable and estimates whether direct WebRTC is likely.

Register the optional framework-free UI with `import 'hostless/ui/register';`:
`<hostless-lobby>` (create / join / share), `<hostless-link>` (direct vs relay,
ping), `<hostless-sync>` (link devices), `<hostless-netcheck>`.

## How it works

```
 sessions   TurnMatch · Replica · HostAuthority
 room       signed hellos, peers, liveness, versions, channels
 link       seq / ack / SACK / RTO / congestion window / fragmentation / deflate   ← one per peer
 paths      WebRTC (Trystero) · Nostr relays · MQTT brokers · BroadcastChannel   ← defaults
 crypto     PBKDF2 room topics · AES-GCM · Schnorr (BIP-340) · x-only ECDH
```

The public topic derives from the code and app ID (60 000 rounds of PBKDF2 by default).
Hellos are signed and encrypted with a room key; data between two players is encrypted with a
pairwise key derived via ECDH. Hellos, TurnMatch moves and Replica ops use Schnorr signatures.
When the direct channel is unhealthy, the link uses available fallback paths. Nostr rotates among
relays (up to two per data publish by default) rather than sending each frame to every relay.

Read [architecture](docs/architecture.md) · [sessions](docs/sessions.md) · [sync & stats](docs/sync.md) ·
[security model](docs/security.md) · [testing your game](docs/testing.md) · [public endpoints](docs/endpoints.md).

### Battle-tested origins

hostless merges and hardens the networking of three games:
[influence-web](https://github.com/NELKIO/influence-web) (multipath links, Nostr socket replacement, MQTT, host rooms),
[RU-Fast-Food-Locator-Game](https://github.com/NELKIO/RU-Fast-Food-Locator-Game) (signed seats, resumable
duels, mailbox, device sync — played across countries over VPNs and mobile networks) and
[hexceed-web](https://github.com/NELKIO/hexceed-web) (co-op op logs). An optional integration test runs the locator's duel
engine unchanged on `TurnMatch` when the game sources are available locally.

## Compared to

Out of the box, without running your own server:

| | hostless | Trystero | PeerJS | y-webrtc | hosted (Playroom, Photon…) |
|---|:-:|:-:|:-:|:-:|:-:|
| no server of your own | ✅ | ✅ | ⚠️ public PeerServer | ⚠️ signaling server | ❌ vendor backend |
| fallback without WebRTC | ✅ relays | ❌ (TURN optional) | ❌ | ❌ | ✅ |
| message order across path switches on one link | ✅ | — | — | — | ✅ |
| resumable matches after reload | ✅ persistent seats | ❌ | ❌ | ⚠️ document only | ⚠️ |
| verified turns / anti-forgery | ✅ signed | ❌ | ❌ | ❌ | ⚠️ |
| cross-device progress without accounts | ✅ | ❌ | ❌ | ❌ | ❌ |

Trystero is great at what it does — hostless uses it for the WebRTC part.

## Quality

- **Unit and integration tests** on fake networks, relays and brokers with a manual clock: fuzzed
  link schedules with up to 40 % loss, duplication and reordering; property-tested CRDT laws; session
  tests for crashes, reloads, forgeries and version mismatches.
- **Browser scenarios** in two isolated Chromium profiles with real WebRTC: direct, Nostr-only,
  MQTT-only, WebRTC killed mid-match, reload mid-match, result from the mailbox, co-op canvas, device sync —
  run against local servers in CI and against **public infrastructure** with `npm run test:live`.
- Regression tests from independent reviews cover reloads, concurrent edits and partial network failures.

## Limits

- Public relays offer no guarantee of availability or retention. Configure and test endpoints you
  control for critical connections.
- `Replica` defaults to a live limit of 100,000 ops. A seat journal keeps your own ops and up to
  5,000 ops from other authors in total. Recovery of missing ops needs a peer that still has them.
- Relay latency suits turn-based and casual real-time games, not twitch shooters.
- Signatures authenticate moves but cannot prevent a player from signing conflicting moves.
- `PublicStats` reports are public and totals can be inflated by anyone.
- No host migration in `HostAuthority`: when the host's page is gone, the room waits for it.

## Development

```sh
npm test               # unit + integration
npm run test:browser   # Chromium × 2, real WebRTC, local relays
npm run test:live      # the same through public relays and brokers
npm run scan           # re-check the default public endpoints
npm run demo           # build and serve the demos on http://127.0.0.1:4321
```

Contributions welcome — see [CONTRIBUTING](CONTRIBUTING.md). Working with an AI agent? Point it at
[AGENTS.md](AGENTS.md) (or [CLAUDE.md](CLAUDE.md) for Claude Code).

<div align="center">

MIT © [NELKIO](https://github.com/NELKIO)

</div>
