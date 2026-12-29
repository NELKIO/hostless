# Device sync and public statistics

Both factories take an `app` **string**, not the `AppInfo` object used for rooms. Each uses public
Nostr storage by default. Override `relays` on each independently of room [endpoints](endpoints.md).

## DeviceSync

One document per player, encrypted, optionally compressed and stored as a replaceable Nostr event.
The sync key (32 symbols, 160 bits) is the account: the first device creates it, the next ones get
it as a link `…#sync=KEY` or by typing it.

```ts
const sync = createDeviceSync<Save>({
  app: 'my-game',
  store: { read: () => save, write: (next) => persist(next), subscribe: (f) => onLocalChange(f) },
  merge: (local, remotes) => remotes.reduce(join, local),   // MUST be a join (see below)
  version: 1,                                               // bump when the format changes
});
await sync.start(); // sync now, then every 90 s while visible; local changes debounce for 2.5 s
if (sync.status.state === 'off' && !sync.key) {
  const result = await sync.link(firstDevice ? DeviceSync.newKey() : text, null); // text: key or #sync= link
  if (!result.ok) showError(result.reason);
}
sync.status.state; // off | syncing | ok | offline | unreadable | outdated | error | paused
```

`link()` returning `ok: true` means the key was stored, not that a relay accepted the document.
Check `sync.status.state`, `relays`, `at` (last success) and `error`. A failed key read can make
`sync.key` look absent: `syncNow()` reports `error`, and `link()` refuses to overwrite an unreadable
key store (`reason: 'storage'`).

An authentic but unreadable document blocks publishing (`unreadable`); a newer **format** is
neither merged nor overwritten (`outdated`, ask the user to refresh). For compatible formats,
the publication timestamp advances at least one second beyond the newest observed timestamp,
even if the local clock is behind. A relay may refuse future timestamps.

Concurrent requests share a single follow-up run. `stop()` removes automatic
triggers; `start()` reinstalls them. `unlink()` returning `false` disables sync on this instance but
means the key may remain on disk: retry removal before reloading. A retry must not delete a
replacement installed by another tab. If the original key could not be read, check `sync.key`
again and confirm the current account before removing it. An explicit `link(key)` can replace an
existing account. Use `link(key, null)` to require an unlinked device, or pass the previously
observed key instead of `null` to replace that account only. A mismatch gives `ok: false` and
`reason: 'key-changed'`. `unlink(expectedKey)` leaves a different current key untouched: check
`sync.key` after success. These checks reduce stale UI mistakes, not simultaneous writes from
independent tabs; localStorage has no atomic compare-and-swap.

`write(next)` must update the local save or return `false` / throw on failure. Install changes
synchronously or serialize them with local edits. For concurrent writers implement
`store.updateAtomic(change)` to read the latest value, apply `change` and save inside one lock or
transaction shared with local edits (see `demo/clicker.ts`). When supplied, `updateAtomic` must
invoke `change` even if a cached read appears current. An arbitrary asynchronous `write`
cannot by itself prevent lost updates. Without `subscribe`, call `sync.schedule()` or
`await sync.syncNow()` after local changes.

## Relay query limits

`queryRelays(filter, options)` counts distinct relay URLs. By default each relay has a budget of
8 MiB of responses (`maxResponseBytes`) and 5,000 events (`maxEvents`), further limited by
`filter.limit`. Exceeding either limit fails that relay. Only complete responses contribute to
`events` and `reachable`. A failed `perRelay` entry (`ok: false`) can contain a partial result;
never treat it as a complete snapshot. Callers must verify events themselves.

## Writing `merge`

The merge must be commutative, associative and idempotent, or devices will disagree. Build it from
`crdt`:

| need | use |
|---|---|
| counters that only grow (xp, wins, cards collected) | `ledger.record(l, device, totals)` locally, `ledger.merge` to join, `ledger.total` to show |
| "latest choice wins" (selected team, settings) | create each register with `crdt.setLww(value, at)`; merge with `crdt.lww(a, b)` |
| collections | `union` |
| best score | `max` |
| a record of the above | `object({ field: merger, ... })` (unknown fields: deterministic `pickMax`) |
| per-key maps | `mapOf(inner)` |

Property tests check the laws for every merger (`tests/unit/crdt.test.ts`); run your own composite
through the same `laws()` helper.

## PublicStats

```ts
const stats = createPublicStats({ app: 'my-game', report: () => ({ games, wins, byHero }) });
stats.schedule();              // after changes; publishes after 20 s of quiet
const t = await stats.totals(); // { players, sums, maps, updatedAt }
if (!stats.reachable) showOffline(); // no relay completed the query, not a genuine zero
else top(t.maps.byHero, 3);
```

Publishing requires a stored browser key. `await stats.publish()` returns the number of relays that
accepted the report (zero also covers skipped reports). After partial success, a later call can retry
the same signed event, without giving old stats a newer timestamp. `maxResponseBytes` (8 MiB)
and `maxEvents` (5,000) bound each relay query. Over-budget responses don't contribute to totals;
raise the limits for large datasets if the client can handle them. Totals use the newest valid report seen per key. Reports are **public**, and totals
are indicative: relays can omit reports and anyone can publish invented ones.

With DeviceSync, report only this device's part: `ledger.of(save.xp, [deviceId('my-game')])`.
If storage is unavailable, the fallback device ID is reused in memory, not guaranteed across reloads.
