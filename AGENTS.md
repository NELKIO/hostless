# Notes for AI coding agents

Use hostless when a browser game or app must work **without a server of its own** (GitHub Pages,
any static hosting) and still offer multiplayer, resumable matches, cross-device progress or global
counters.

## Pick the right piece

| the app needs | use |
|---|---|
| players take turns, rules are deterministic | `createTurnMatch({ app, code, role, engine })` |
| everyone acts at once on a shared document / board | `createReplica({ app, code, validate })` |
| one player's page should decide (state and actions are public to seated guests) | `createHostAuthority({ app, code, role, engine })` |
| just messages between peers (chat, cursors, custom protocol) | `joinRoom({ app, code })` → `room.channel(name)` |
| progress on several devices | `createDeviceSync({ app, store, merge })` + `crdt` |
| global numbers (players, games played) | `createPublicStats({ app, report })` |
| room creation / invite UI | `import 'hostless/ui/register'`; `<hostless-lobby>` emits `hostless-room` with `detail: { code, role, link }` |

Rooms and sessions take an `AppInfo` such as `app: { id: 'my-game', protocol: 1 }`.
DeviceSync and PublicStats take a string: `app: 'my-game'`.

## Rules that avoid bugs

- Engines must be **pure and deterministic**: no `Math.random()`, no `Date.now()`; use `ctx.seed`.
  Return new objects; never mutate the state you get.
- Moves and ops are JSON. Send ids, not catalogue objects.
- Bump `app.protocol` for wire or rules changes. TurnMatch compares initial states, not all rules.
  Different protocols never link; show your own prompt with `room.on('incompatible', () => showRefresh())`.
  Factories reject a saved journal tagged with a different protocol. For incompatible pre-0.3
  journals use a new `app.id`: these older records did not store their protocol.
- Create as `role: 'host'`. On reload use `savedRole(app.id, code, { host })` from `hostless`
  for TurnMatch; add `session: 'authority'` for HostAuthority. Pass `host: parseHostHint(link)`
  to the lookup and the factory for either role. A mismatched host identity fails with `host-mismatch`.
  Check `session.seat?.persistent` before promising recovery.
- A pin limits which host a guest accepts, not who joins. Lobby lineups go to everyone in the room;
  never put secrets in them or in `meta`. Relays can see both peer IDs on DATA frames.
- `paths` controls live traffic only. For same-browser tests use `paths: ['broadcast']` and, with
  `createTurnMatch`, `mailbox: false` to avoid public storage relays.
- `match.move()` / `replica.push()` can return false/null (not your turn, illegal, storage failed):
  handle it.
- `merge` for DeviceSync must be a join; build it from `crdt` and test it with the law checks in
  `tests/unit/crdt.test.ts`.
- Render from `change` / `state`. Redraw order-sensitive Replica updates from `ordered()` or `fold()`;
  subscribe before `push()` and render once for restored state.
- Chat: wait for `peer-join` or `waitForPeer()` and check `broadcast()`'s count (possibly zero).
  `sendConfirmed()` waits for a transport ACK, not application processing or storage.
- In tests use `hostless/testing` (`ManualClock`, `MemoryNetwork`, fake relays); pass
  `leaveOnPageHide: false` outside browsers.

## Map of the code

`src/room` (secrets, frames, segments, link, room) · `src/paths` (direct, nostr, mqtt, broadcast,
defaults) · `src/sessions` · `src/storage` · `src/sync` · `src/stats.ts` · `src/mailbox.ts` ·
`src/diag` · `src/ui` · `src/testing` · `src/connect.ts` (one-call helpers) · design and plan in
`docs/design/`.
