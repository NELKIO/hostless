# Sessions

All three sessions run on a `Room`; use the `create*` helpers to get the seat, the room and the
mailbox (TurnMatch only) in one call, or construct them yourself (`new TurnMatch({ room, engine, role, seat })`).
Use `await session.close()` to release all resources from a factory. `HostlessError.code` distinguishes
`seat-busy` from `no-path` (no path could be opened, not a guarantee of internet connectivity).
Concurrent `close()` calls share the same shutdown. Closing releases the seat without deleting it.

## Factory options

Pass room options such as `app: { id: 'my-game', protocol: 1 }`, `paths`, `meta`, `maxPeers`,
`clock` and `link` directly to a factory. The factory supplies the identity. It also forwards these
session options (defaults shown; times in milliseconds):

| factory | session options |
|---|---|
| `createTurnMatch` | `engine`, `role`, `host`, `seats: 2`, `channel: 'tm'`, `silentMs: 12000`, `reconnectMs: 25000`, `headMs: 4000`, `mailbox: true`, `mailboxRelays` |
| `createReplica` | `doc: 'main'`, `validate`, `channel: 'rp'`, `syncMs: 4000`, `batchMs: 30`, `maxOps: 100000`, `journalOthers: 5000` |
| `createHostAuthority` | `engine`, `role`, `host`, `maxSeats: 16`, `channel: 'ha'`, `heartbeatMs: 3000`, `meta` (also sent on join) |

Use the same channel and compatible limits on all peers. `maxPeers` includes yourself; for
TurnMatch it must be at least `seats`. An injected `clock` also supplies seat timestamps.
Bump `app.protocol` for every rules or wire change.
Different protocols cannot link. The app supplies the UI, for example:
`session.room.on('incompatible', ({ theirs }) => showRefresh(theirs.version))`.

The factories pass `protocol: app.protocol` to `openSeat`. A nonempty journal with a different
protocol is rejected before the room opens (`HostlessError.code === 'protocol-mismatch'`), without
rewriting the record. Old journals without this field are assumed compatible and tagged on their
next write. Use a new `app.id` for breaking changes incompatible with those older saves; e.g.
`{ id: 'my-game-v2', protocol: 2 }`. A manually opened seat only checks `protocol` if supplied.

## Seats and reloads

Create a room as `role: 'host'`. Once the host has a room, share
`inviteLink(code, { host: session.room.peerId })`. On reload or when opening an invite:

```ts
const host = parseHostHint(link);
const role = savedRole(app.id, code, { session: 'turn', host }) ?? 'guest';
const match = await createTurnMatch({ app, code, engine, role, host });
```

`savedRole(appId, code, options?)` looks up a local role without locking a seat. Use `session: 'turn'`
(default) for TurnMatch seats (`host` / `guest`) or `'authority'` for HostAuthority seats
(`authority:host` / `authority:guest`). Pass the same `storage` as the factory if customized.
Without a hint the saved host wins; with `host` only a matching host ID or prefix wins. Otherwise
it returns `'guest'` if a guest seat exists, or `null`. The example assumes an invite on a miss,
not creation. The lookup does not verify a guest's history or pin the host: pass `host` to the
factory too. A host opening a pinned link requires the matching saved identity (`expectedPeer`
on `openSeat`), even if Web Locks or storage have stopped working. Otherwise the factory rejects
with `HostlessError.code === 'host-mismatch'`. Invalid saved matches and host journals can also
cause opening to fail.
`listSeats(app.id)` also exposes each seat's `persistent` flag. Replica seats use `replica:<doc>`;
changing only `channel` does not create a new seat.

Factories try to persist by default (`storage` and `locks` override localStorage and Web Locks).
Without usable storage or lock support a new seat is volatile. `persist: false` skips the seat
entirely. Check `session.seat?.persistent` before promising reload recovery, and handle later
`storage-error` events. A successful in-memory commit does not survive a reload.

For a seat you opened with `openSeat()`, `await seat.release()` keeps the identity and journal.
To delete both, use `Seat.tryRemove(): Promise<boolean>` **instead of** releasing first. It always
releases the seat, even if deletion fails; `false` means deletion failed or the seat was already
released. `await seat.remove()` remains best effort and returns no success flag.

## TurnMatch — turn-based, 2..N seats

```ts
interface TurnEngine<S, M, L> {
  validateLineup?(lineup: unknown): boolean;   // team / deck / options a player brings
  validateMove?(move: unknown): boolean;
  setup(lineups: L[], ctx: SetupContext): S;   // deterministic; use ctx.seed for randomness
  turn(state: S): number | null;               // seat to move, null when over
  apply(state: S, seat: number, move: M): S | null;   // pure; null = illegal
  result(state: S): { winner: number | null; draw?: boolean } | null;
  signature?(state: S): string;                // default sha256 of stable JSON
}
```

Flow:
1. `match.ready(lineup)` in the lobby (call again to change it; `ready(null)` withdraws). The latest
   revision wins. **Every connected room participant can see lobby lineups**; keep secrets out.
   A guest's `host` pin limits which host's match headers it accepts, not who joins the lobby.
2. The host proposes a match when every seat is ready. Everyone recomputes `setup` and checks
   the signature. Until confirmation, `phase` stays `lobby` but a proposed lineup is locked (`ready`
   returns `false`). Wait for `start` or check `myTurn`. A setup mismatch stops the match with
   `version`; matching initial state signatures cannot detect all rule changes.
3. `match.move(m)` → `false` if not your turn, invalid, too large, at the 100,000-move limit,
   or the journal could not be stored. Keep the header plus any one move within the room limit.
4. Events: `change`, `lobby`, `start`, `move`, `result` (once per match; again after a reload until
   you call `settle()`), `stop`, `seat-status` (`online` / `away` / `waiting`), `incompatible`,
   `storage-error`. Catch-up can install several moves before notifying listeners in index order;
   don't assume `match.state` is the intermediate state of each `move` event.

Before the start, `leave()` tells peers the player left the lobby. During play it only pauses
(others wait; a persistent seat can return). `leave({ quit: true })` ends the match. The session
refreshes lobby or history announcements every `headMs`. `silentMs` and `reconnectMs` are the
silence thresholds for `away` and `waiting`; a peer that leaves the room goes straight to `waiting`.

Attach `result` immediately after `await createTurnMatch(...)`. Award by `matchId` idempotently,
then call `settle()`. If saving fails, `storage-error` fires and `settled` remains false.

**Mailbox:** `createTurnMatch` enables public Nostr storage by default, even with only `direct`
or `broadcast` paths. `nostr.relays` does not redirect it. Use `mailboxRelays` or disable it:
`createTurnMatch({ app, code, role, engine, paths: ['broadcast'], mailbox: false })` for local tabs.
See [endpoints](endpoints.md) for private infrastructure.

When a seat has not confirmed the final history, publication starts immediately and
`await match.close()` waits for the current attempt. This is best effort: relays can reject large
archives, evict them before the 30-day expiration, or be unavailable. Abrupt tab closure can
interrupt publication. A seat waiting for an absent player looks there (backoff 10 s → 60 s)
and accepts the copy only if it verifies and *finishes* the match.

Tips:
- Put everything that affects the rules into the lineups or the engine; anything else is local.
- Keep moves small (cell index, card id); send ids, not objects, and rebuild from your catalogue.
- `ctx.seed` gives deterministic randomness, not a fairness guarantee: the host selects the match id.

## Replica — co-op and shared state

```ts
const r = await createReplica<Pixel>({ app, code, validate: isPixel });
function redraw() {
  clearCanvas();
  for (const { op } of r.ordered()) drawPixel(op);
}
r.on('change', redraw);
redraw(); // include restored ops
if (r.push(pixel) === null) showNotSaved(); // local events fire synchronously
```

A local `push()` batches transmission for `batchMs`, not event delivery. `op` events preserve
each author's sequence, not a global order. For order-sensitive updates use
`ordered()` (Lamport clock, author, sequence) or render `r.fold(reducer, init)` on each `change`.
The fold caches with the same reducer and initial value and recomputes after earlier insertions.
Treat its accumulator as immutable. Public operations are detached snapshots of signed log entries.

Peers exchange version vectors (`r.vector()`) every `syncMs` and on (re)join. If a vector no
longer fits the message limit, periodic sync rotates through bounded batches of operations;
recovery can take many intervals. A late joiner
can recover only ops still held by reachable peers. Each seat journals its own ops plus prefixes
of other authors' logs (`journalOthers`: 5,000 ops **total** by default). Missing suffixes must be
fetched again after reload. The live log defaults to 100,000 ops (`maxOps`); this isn't an archive.

An authentic op that fails `validate` blocks that author's log from that sequence onward (event `invalid`).
The cache of blocks for inactive remote authors with no stored ops is bounded; old blocks can expire.
`push()` returns `null` for rejected operations, including invalid or oversized input, capacity
(`maxOps` includes buffered gaps), and storage failures. If your own journal cannot be fully
replayed, local writes stop with `storage-error` rather than reusing a sequence number. Keep
limits consistent across peers and reloads. Batches can split, individual operations cannot.

## HostAuthority — the host decides

```ts
interface AuthorityEngine<S, A> {
  init(): S;
  join?(state: S, seat: number, meta: Record<string, unknown>): S;
  leave?(state: S, seat: number): S;
  apply(state: S, seat: number, action: A): S | null | string;   // string = rejection reason
  validateAction?(action: unknown): boolean;
  hash?(state: S): string;
}
```

Guests call `act(action)` (returns a request id), listen for `accepted` / `rejected`, and follow
`state` events. The host applies an accepted `act` immediately and returns its sequence number.
Every act carries the hash of the new state; a guest whose replay disagrees emits `desync` and
requests a snapshot. `heartbeatMs` rounds up to the next 500 ms tick (minimum 500 ms); use
the same value on all peers. A returning guest's
journal is a cache: the host decides whether the same identity still has a seat.

A persistent host commits before announcing an act, join or release. A failed commit emits
`storage-error`; guests can receive a `storage` rejection. Keep every action and full welcome
snapshot within the room message limit; an oversized transition is rejected as `too large`.
`act()` can return `null` locally, including when a guest has issued 50 requests since its oldest
unanswered one. Retry deduplication is bounded and ends at seat release. `release(peer)` is not
a ban: a guest that receives the leave clears its state and emits `released`; an offline guest
may retain cached state until it reconnects. Join retries carry an optional attempt ID so that
an in-flight retry cannot immediately undo a release. Legacy guests without this field need a
fresh connection to rejoin after release.

**Every seated guest receives the full replicated state and replays actions.** Keep secrets out
of both. For example, replicate `{ handSizes: [3, 4] }`, keep the hands in separate host-only
storage, and send each hand only to its owner via `room.send(peer, hand, { channel: 'private' })`.
A separate message cannot hide fields already included in a snapshot.
