import { describe, expect, it } from 'vitest';
import { MemoryStorage } from '../../src/storage/kv.js';
import { ledger, type Ledger } from '../../src/sync/crdt.js';
import { accountOf, DeviceSync, openDoc, sealDoc, type SyncStore } from '../../src/sync/device-sync.js';
import { FakeNostrNetwork } from '../../src/testing/fake-nostr-relay.js';
import { ManualClock } from '../../src/util/timers.js';

function device(relayCount = 1, clockOffsetMs = 0, version = 1, notificationDelay = 0) {
  const clock = new ManualClock();
  const net = new FakeNostrNetwork(clock);
  const relays = Array.from({ length: relayCount }, (_, i) => net.add(`wss://r${i}.test`));
  const key = DeviceSync.newKey();
  const account = accountOf('game', key);
  const storage = new MemoryStorage();
  const document = new EventTarget();
  const listeners = new Set<() => void>();
  let doc: Ledger = {};
  const store: SyncStore<Ledger> = {
    read: () => doc,
    write(next) {
      doc = next;
      for (const listener of listeners) {
        if (notificationDelay) clock.setTimeout(listener, notificationDelay);
        else listener();
      }
    },
    subscribe: (f) => (listeners.add(f), () => listeners.delete(f)),
  };
  const flags = { paused: false };
  const sync = new DeviceSync({
    app: 'game', version, store, keyStorage: storage, document, relays: net.urls, ws: net.ws,
    clock: clockOffsetMs ? new ManualClock(clock.now() + clockOffsetMs) : clock,
    paused: () => flags.paused, debounceMs: 50,
    merge: (local, remotes) => remotes.reduce(ledger.merge, local),
  });
  const states: string[] = [];
  sync.events.on('status', (s) => states.push(s.state));
  function seed(remote: Ledger, created = Math.floor(clock.now() / 1000) - 60) {
    relays[0].stored.push(sealDoc(account, { v: 1, doc: remote }, created));
  }
  async function finish<T>(pending: Promise<T>): Promise<T> {
    await clock.advanceAsync(40);
    return pending;
  }
  return { sync, store, key, storage, document, flags, states, relays, account, clock, seed, finish };
}

describe('device merge persistence', () => {
  it('reports an error instead of publishing when the transaction never runs its callback', async () => {
    const { sync, store, key, seed, finish, relays } = device();
    store.write({ phone: { xp: 2 } });
    seed({ laptop: { xp: 10 } });
    store.updateAtomic = () => {};
    await finish(sync.link(key));
    expect(sync.status.state).toBe('error');
    expect(relays[0].stats.events).toBe(0);
  });

  it('uses the atomic snapshot even when the cached read needs no merge', async () => {
    const { sync, store, key, seed, finish, account, relays } = device();
    const cached = { laptop: { xp: 10 } };
    store.write(cached);
    seed(cached);
    const latest = { laptop: { xp: 11 } };
    store.updateAtomic = (change) => store.write(change(latest));
    await finish(sync.link(key));
    expect(openDoc(account, relays[0].stored[0])).toEqual({ doc: { v: 1, doc: latest } });
  });

  it('never publishes a skipped atomic merge if a key read fails only during the transaction', async () => {
    const { sync, store, key, storage, seed, finish, relays, states } = device();
    store.write({ phone: { xp: 2 } });
    seed({ laptop: { xp: 10 } });
    let merges = 0;
    sync.events.on('merged', () => merges++);
    store.updateAtomic = (change) => {
      storage.failReads = true;
      const next = change(store.read());
      storage.failReads = false;
      return store.write(next);
    };
    await finish(sync.link(key));
    expect(relays[0].stats.events).toBe(0);
    expect(merges).toBe(0);
    expect(states).toEqual(['syncing', 'error']);
  });

  it.each(['sync', 'async'])('does not report a merge after write returns false (%s); recovers on retry', async (mode) => {
    const { sync, store, key, seed, finish, states } = device();
    seed({ laptop: { xp: 10 } });
    let merges = 0;
    sync.events.on('merged', () => merges++);
    const write = store.write;
    store.write = mode === 'sync' ? () => false : async () => false;
    await finish(sync.link(key));
    expect(states).toEqual(['syncing', 'error']);
    expect(sync.status.at).toBeNull();
    expect(merges).toBe(0);
    expect(store.read()).toEqual({});
    store.write = write;
    await finish(sync.syncNow());
    expect(sync.status.state).toBe('ok');
    expect(merges).toBe(1);
    expect(store.read()).toEqual({ laptop: { xp: 10 } });
  });

  it('ignores delayed notifications of atomic commits but still syncs the next local edit', async () => {
    const { sync, store, key, clock, states, seed } = device(1, 0, 1, 15);
    seed({ laptop: { xp: 10 } });
    store.updateAtomic = (change) => store.write(change(store.read()));
    const linked = sync.link(key);
    await clock.advanceAsync(300);
    await linked;
    expect(store.read()).toEqual({ laptop: { xp: 10 } });
    expect(states).toEqual(['syncing', 'ok']);
    store.write({ laptop: { xp: 11 } });
    await clock.advanceAsync(300);
    expect(states).toEqual(['syncing', 'ok', 'syncing', 'ok']);
  });

  it('does not suppress a matching local edit after a failed write', async () => {
    const { sync, store, key, seed, finish, clock, states } = device();
    const remote = { laptop: { xp: 10 } };
    seed(remote);
    const write = store.write;
    store.write = () => false;
    await finish(sync.link(key));
    store.write = write;
    store.write(remote);
    await clock.advanceAsync(100);
    expect(states).toEqual(['syncing', 'error', 'syncing', 'ok']);
  });

  it('merges with the latest local progress inside a delayed atomic update', async () => {
    const { sync, store, key, seed, finish, clock, account, relays } = device();
    store.write({ phone: { xp: 1 } });
    seed({ laptop: { xp: 10 } });
    let release!: () => void;
    store.updateAtomic = async (change) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return store.write(change(store.read()));
    };
    const pending = sync.link(key);
    await clock.advanceAsync(10);
    store.write({ phone: { xp: 2 } });
    release();
    await finish(pending);
    expect(ledger.total(store.read())).toEqual({ xp: 12 });
    expect(openDoc(account, relays[0].stored[0])).toEqual({ doc: { v: 1, doc: store.read() } });
    sync.stop();
  });
});

describe('device sync lifecycle', () => {
  it('does not replace the linked account when storage reads fail', async () => {
    const { sync, storage, key, finish } = device();
    await finish(sync.link(key));
    storage.failReads = true;
    expect(await sync.link(DeviceSync.newKey())).toEqual({ ok: false, reason: 'storage' });
    expect((await sync.syncNow()).state).toBe('error');
    storage.failReads = false;
    expect(sync.key).toBe(key);
  });

  it('derives the same account from a formatted key read from storage', async () => {
    const { sync, storage, key, finish, seed, store } = device();
    seed({ laptop: { xp: 10 } });
    storage.setItem('hostless:game:sync', `#sync=${key.toLowerCase()}`);
    await finish(sync.syncNow());
    expect(sync.key).toBe(key);
    expect(store.read()).toEqual({ laptop: { xp: 10 } });
  });

  it('does not install a paused retry after stop races with start', async () => {
    const { sync, flags, clock, key, finish, relays } = device();
    await finish(sync.link(key));
    const before = relays[0].stats.connections;
    flags.paused = true;
    const pending = sync.start();
    sync.stop();
    await pending;
    flags.paused = false;
    await clock.advanceAsync(3050);
    expect(relays[0].stats.connections).toBe(before);
  });

  it('recovers after the pause check throws during a queued sync', async () => {
    const { sync, flags, key, finish } = device();
    let fail = true;
    Object.defineProperty(flags, 'paused', { get() {
      if (fail) {
        fail = false;
        throw new Error('cannot read match state');
      }
      return false;
    } });
    const first = sync.link(key);
    const queued = sync.syncNow();
    const [linked, retried] = await finish(Promise.all([first, queued]));
    expect(linked.status?.state).toBe('error');
    expect(retried.state).toBe('ok');
  });

  it('queues a sync for a replacement key instead of reporting off during the first query', async () => {
    const { sync, key, clock, storage, seed, store, states, relays, finish } = device();
    seed({ previous: { xp: 10 } });
    const replacement = DeviceSync.newKey();
    const account = accountOf('game', replacement);
    const doc = { current: { xp: 2 } };
    relays[0].stored.push(sealDoc(account, { v: 1, doc }, Math.floor(clock.now() / 1000) - 60));
    storage.setItem('hostless:game:sync', key);
    const pending = sync.start();
    await clock.advanceAsync(2);
    storage.setItem('hostless:game:sync', replacement);
    expect((await finish(pending)).state).not.toBe('off');
    expect(states).not.toContain('off');
    expect(sync.status.state).toBe('ok');
    expect(store.read()).toEqual(doc);
    expect(sync.key).toBe(replacement);
    sync.stop();
  });

  it('checks the expected account at the storage boundary while preserving explicit replacement', async () => {
    const { sync, key, storage, finish } = device();
    const replacement = DeviceSync.newKey();
    await finish(sync.link(key, null));
    expect(await sync.link(replacement, null)).toEqual({ ok: false, reason: 'key-changed' });
    expect(sync.key).toBe(key);
    await finish(sync.link(replacement));
    expect(sync.unlink(key)).toBe(true);
    expect(sync.key).toBe(replacement);
    expect(storage.length).toBe(1);
    await finish(sync.syncNow());
    expect(sync.unlink(replacement)).toBe(true);
    expect(storage.length).toBe(0);
  });

  it('requires a new unlink after a failed initial read leaves the removal target unknown', async () => {
    const { sync, key, storage, finish } = device();
    await finish(sync.link(key));
    storage.failReads = true;
    expect(sync.unlink()).toBe(false);
    storage.failReads = false;
    sync.unlink();
    expect(sync.key).toBe(key);
    expect(sync.unlink()).toBe(true);
    expect(storage.length).toBe(0);
  });

  it('stays disabled after failed durable unlink until removal is retried', async () => {
    const { sync, storage, key, clock, relays, finish } = device();
    await sync.start();
    await finish(sync.link(key));
    const connections = relays[0].stats.connections;
    storage.failWrites = true;
    expect(sync.unlink()).toBe(false);
    expect(sync.key).toBeNull();
    expect(sync.status.state).toBe('error');
    sync.schedule(1);
    await finish(sync.syncNow());
    await clock.advanceAsync(91_000);
    expect(relays[0].stats.connections).toBe(connections);
    expect(sync.status.state).toBe('error');
    storage.failWrites = false;
    expect(sync.unlink()).toBe(true);
    expect(storage.length).toBe(0);
    expect(sync.status.state).toBe('off');
    await finish(sync.link(key));
    expect(sync.status.state).toBe('ok');
    sync.stop();
  });

  it.each([false, true])('ignores a pending publication and skips retries after unlink (refused: %s)', async (refused) => {
    const { sync, key, seed, store, clock, relays, states, finish } = device();
    seed({ phone: { xp: 1 } });
    store.write({ phone: { xp: 2 } });
    if (refused) relays[0].behaviour.refuse = 'rate-limited';
    const pending = sync.link(key);
    await clock.advanceAsync(10); // EVENT arrived; OK is still on its way
    expect(relays[0].stats.events).toBe(1);
    sync.unlink();
    await finish(pending);
    expect(states).toEqual(['syncing', 'off']);
    expect(relays[0].stats.events).toBe(1);
  });

  it('does not apply an obsolete atomic merge when unlinked before the transaction starts', async () => {
    const { sync, store, key, seed, clock, states, finish } = device();
    seed({ laptop: { xp: 10 } });
    let merges = 0;
    sync.events.on('merged', () => merges++);
    store.updateAtomic = async (change) => {
      await new Promise<void>((resolve) => clock.setTimeout(resolve, 10));
      return store.write(change(store.read()));
    };
    const pending = sync.link(key);
    await clock.advanceAsync(10);
    sync.unlink();
    await finish(pending);
    expect(store.read()).toEqual({});
    expect(merges).toBe(0);
    expect(states).toEqual(['syncing', 'off']);
  });

  it('invalidates an old query even when the same key is immediately linked again', async () => {
    const { sync, clock, key, states, finish } = device();
    const first = sync.link(key);
    await clock.advanceAsync(2);
    sync.unlink();
    await finish(Promise.all([first, sync.link(key)]));
    expect(states).toEqual(['syncing', 'off', 'syncing', 'ok']);
  });

  it('queues a synchronous status listener behind the current sync', async () => {
    const { sync, key, states, finish } = device();
    sync.events.once('status', () => void sync.syncNow());
    await finish(sync.link(key));
    expect(states).toEqual(['syncing', 'ok', 'syncing', 'ok']);
  });

  it('reinstalls both automatic triggers after stop and restart', async () => {
    const { sync, key, store, document, relays, clock, finish } = device();
    await finish(sync.link(key));
    await finish(sync.start());
    sync.stop();
    const before = relays[0].stats.connections;
    store.write({ phone: { xp: 1 } });
    document.dispatchEvent(new Event('visibilitychange'));
    await clock.advanceAsync(400);
    expect(relays[0].stats.connections).toBe(before);
    await finish(sync.start());
    store.write({ phone: { xp: 2 } });
    await clock.advanceAsync(100);
    expect(relays[0].stats.events).toBe(3);
    const connections = relays[0].stats.connections;
    document.dispatchEvent(new Event('visibilitychange'));
    await clock.advanceAsync(400);
    expect(relays[0].stats.connections).toBe(connections + 1);
    sync.stop();
  });

  it('exposes paused status and resumes on the scheduled retry', async () => {
    const { sync, key, flags, states, clock } = device();
    flags.paused = true;
    await sync.link(key);
    expect(sync.status.state).toBe('paused');
    flags.paused = false;
    await clock.advanceAsync(3050);
    expect(states).toEqual(['paused', 'syncing', 'ok']);
  });
});

describe('device sync replication', () => {
  it('does not publish an invalid format version that would block future syncs', async () => {
    const { sync, key, finish, relays } = device(1, 0, 1.5);
    await finish(sync.link(key));
    expect(relays[0].stats.events).toBe(0);
    expect(sync.status.state).toBe('error');
  });

  it('replicates to a reachable relay when the only holder disconnects before EOSE', async () => {
    const { sync, key, seed, relays, clock, finish } = device(2);
    seed({ laptop: { xp: 10 } });
    const pending = sync.link(key);
    await clock.advanceAsync(2);
    const [{ socket }] = relays[0].connections;
    const receive = socket.onmessage!;
    socket.onmessage = (event) => {
      receive(event);
      if (JSON.parse(String(event.data))[0] === 'EVENT') relays[0].dropConnections();
    };
    await finish(pending);
    expect(relays[1].stored).toHaveLength(1);
    expect(sync.status.relays).toBe(1);
  });

  it('counts both existing holders and distinct successful publications', async () => {
    const { sync, key, seed, relays, finish } = device(2);
    seed({ laptop: { xp: 10 } });
    relays[0].behaviour.refuse = 'rate-limited';
    await finish(sync.link(key));
    expect(relays[1].stored).toHaveLength(1);
    expect(sync.status.relays).toBe(2);
  });

  it('publishes one second after the latest document even when the local clock is a day behind', async () => {
    const { sync, store, key, seed, clock, relays, finish } = device(1, -86_400_000);
    const latest = Math.floor(clock.now() / 1000);
    seed({ laptop: { xp: 1 } }, latest);
    store.write({ phone: { xp: 2 } });
    await finish(sync.link(key));
    expect(relays[0].stored[0].created_at).toBe(latest + 1);
  });
});
