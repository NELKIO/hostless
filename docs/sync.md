# Device sync and public statistics

## DeviceSync

One document per player, encrypted, compressed and stored on Nostr relays as a replaceable event.
The sync key (32 symbols, 160 bits) is the account: the first device creates it, the next ones get
it as a link `…#sync=KEY` or by typing it.

```ts
const sync = createDeviceSync<Save>({
  app: 'my-game',
  store: { read: () => save, write: (next) => persist(next), subscribe: (f) => onLocalChange(f) },
  merge: (local, remotes) => remotes.reduce(join, local),   // MUST be a join (see below)
  version: 1,                                               // bump when the format changes
});
sync.start();                          // periodic sync (90 s), on visibility, after local changes (2.5 s)
if (!sync.key) {
  const result = await sync.link(firstDevice ? DeviceSync.newKey() : text); // text: key or #sync= link
  if (!result.ok) showError(result.reason);
}
sync.status;                           // off | syncing | ok | offline | unreadable | outdated | error | paused
```

Guards (from a game that shipped this): an authentic document that cannot be read blocks
publishing (`unreadable`); a document written by a newer version is neither merged nor overwritten
(`outdated`, ask the user to refresh). To replace a newer document even when the clock is behind,
the timestamp advances at least one second beyond the newest observed version. A relay may refuse
future timestamps. Concurrent requests share a single follow-up run. `stop()` removes automatic
triggers; `start()` reinstalls them. `unlink()` returning `false` disables sync on this instance but
means the key may remain on disk: retry removal before reloading.

`write(next)` must update the local save or return `false` / throw on failure. Install changes
synchronously or serialize them with local edits. For concurrent writers implement
`store.updateAtomic(change)` to read the latest value, apply `change` and save inside one lock or
transaction shared with local edits (see `demo/clicker.ts`). An arbitrary asynchronous `write`
cannot by itself prevent lost updates. Without `subscribe`, call `sync.schedule()` or
`await sync.syncNow()` after local changes.

## Writing `merge`

The merge must be commutative, associative and idempotent, or devices will disagree. Build it from
`crdt`:

| need | use |
|---|---|
| counters that only grow (xp, wins, cards collected) | `ledger.record(l, device, totals)` locally, `ledger.merge` to join, `ledger.total` to show |
| "latest choice wins" (selected team, settings) | `lww({ at, value })` with `setLww(value)` |
| collections | `union` |
| best score | `max` |
| a record of the above | `object({ field: merger, ... })` (unknown fields: deterministic `pickMax`) |
| per-key maps | `mapOf(inner)` |

Property tests check the laws for every merger (`tests/unit/crdt.test.ts`); run your own composite
through the same `laws()` helper.

## PublicStats

```ts
const stats = createPublicStats({ app: 'my-game', report: () => ({ games, wins, byHero: { … } }) });
stats.schedule();              // after changes; publishes after 20 s of quiet
const t = await stats.totals(); // { players, sums, maps }
if (!stats.reachable) showOffline(); // no relay completed the query, not a genuine zero
else top(t.maps.byHero, 3);
```

Each browser keeps a key and replaces its own report. Totals use the newest valid report per key. With DeviceSync,
report only this device's part: `ledger.of(save.xp, [deviceId('my-game')])`. Totals are indicative:
anyone can publish reports.
