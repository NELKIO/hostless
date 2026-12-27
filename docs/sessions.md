# Sessions

All three sessions run on a `Room`; use the `create*` helpers to get the seat, the room and the
mailbox (TurnMatch only) in one call, or construct them yourself (`new TurnMatch({ room, engine, role, seat })`).
Use `await session.close()` to release all resources from a factory. `HostlessError.code` distinguishes
`seat-busy` from `no-path` (no path could be opened, not a guarantee of internet connectivity).
Without storage or Web Locks a new seat is volatile: check `session.seat?.persistent` before promising reload recovery.

## TurnMatch — turn-based, 2..N seats

```ts
interface TurnEngine<S, M, L> {
  validateLineup?(lineup: unknown): boolean;   // team / deck / options a player brings
  validateMove?(move: unknown): boolean;
  setup(lineups: L[], ctx: { matchId; seats; seed }): S;   // deterministic; use ctx.seed for randomness
  turn(state: S): number | null;               // seat to move, null when over
  apply(state: S, seat: number, move: M): S | null;   // pure; null = illegal
  result(state: S): { winner: number | null; draw?: boolean } | null;
  signature?(state: S): string;                // default sha256 of stable JSON
}
```

Flow:
1. `match.ready(lineup)` in the lobby (call again to change it; `ready(null)` withdraws). The latest
   revision wins.
2. The host proposes a match when every seat is ready. Everyone recomputes `setup` and checks
   the signature. Until confirmation, `phase` stays `lobby` but a proposed lineup is locked (`ready`
   returns `false`). Wait for `start` or check `myTurn`. A setup mismatch stops the match with
   `version`; bump your app protocol for rule changes that don't affect the initial state.
3. `match.move(m)` → `false` if not your turn, invalid, too large, at the 100,000-move limit,
   or the journal could not be stored. Keep the header plus any one move within the room limit.
4. Events: `change`, `lobby`, `start`, `move`, `result` (once per match; again after a reload until
   you call `settle()`), `stop`, `seat-status` (`online` / `away` / `waiting`), `incompatible`,
   `storage-error`.

`leave()` before the start closes the lobby for everyone; during a match it only pauses (others
wait; your seat can come back). `leave({ quit: true })` ends the match.

Attach `result` immediately after `await createTurnMatch(...)`. Award by `matchId` idempotently,
then call `settle()`. If saving fails, `storage-error` fires and `settled` remains false.

Mailbox: when a seat has not confirmed the final history, publication starts immediately and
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
const r = await createReplica<Op>({ app, code, validate: (op, author) => isOp(op) });
r.push(op);                      // signed, committed, broadcast (batched)
r.on('op', (op, { mine }) => …); // causal order per author; for commutative updates
r.ordered();                     // the same total order everywhere: (lamport, author, seq)
r.fold(reducer, init);           // cached fold over ordered(); recomputes only after out-of-order arrivals
r.vector();                      // version vector
```

Anti-entropy runs every 4 s and on every (re)join. A late joiner receives the whole log. An authentic
op that fails `validate` blocks that author's log from that sequence onward (event `invalid`).
`push()` returns `null` for rejected operations, including invalid or oversized input, capacity
(`maxOps` includes buffered gaps), and storage failures. If your own journal cannot be fully
replayed, local writes stop with `storage-error` rather than reusing a sequence number. Keep
limits consistent across peers and reloads. Batches can split, individual operations cannot.

## HostAuthority — the host decides

```ts
interface AuthorityEngine<S, A> {
  init(): S;
  join?(state: S, seat: number, meta): S;
  leave?(state: S, seat: number): S;
  apply(state: S, seat: number, action: A): S | null | string;   // string = rejection reason
  validateAction?(action: unknown): boolean;
  hash?(state: S): string;
}
```

Guests call `act(action)` (returns a request id), get `accepted` / `rejected`, and follow `state`
events. Every act carries the hash of the new state; a guest whose shadow copy disagrees gets a
snapshot (`desync` event). Seats are bound to identities: a guest that reloads with its seat gets its
seat back unless released. `maxSeats` defaults to 16. A persistent host commits before announcing
an act, join or release. A failed commit emits `storage-error`; guests can receive a `storage`
rejection. Keep every action and full welcome snapshot within the room message limit; an oversized
transition is rejected as `too large`. `act()` can return `null` locally, including when a guest has issued 50 requests since
its oldest unanswered one. Retry deduplication is bounded and ends at seat release. `release()`
is not a ban: a guest that receives the leave clears its state and emits `released`; an offline
guest may retain cached state until it reconnects.

**Every seated guest receives the full replicated state and replays actions.** Keep secrets out
of both. For example, replicate `{ handSizes: [3, 4] }`, keep the hands in separate host-only
storage, and send each hand only to its owner via `room.send(peer, hand, { channel: 'private' })`.
A separate message cannot hide fields already included in a snapshot.
