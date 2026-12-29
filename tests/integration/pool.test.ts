import { describe, expect, it } from 'vitest';
import { queryRelays } from '../../src/nostr/pool.js';
import { MemoryStorage } from '../../src/storage/kv.js';
import { accountOf, DeviceSync, sealDoc } from '../../src/sync/device-sync.js';
import { FakeNostrNetwork } from '../../src/testing/fake-nostr-relay.js';
import { ManualClock } from '../../src/util/timers.js';

function setup() {
  const clock = new ManualClock();
  const net = new FakeNostrNetwork(clock);
  function relay(url: string, events: unknown[]) {
    const r = net.add(url);
    const receive = r.receive.bind(r);
    r.receive = (conn, text) => {
      const [type, sub] = JSON.parse(text);
      if (type !== 'REQ') return receive(conn, text);
      // Ignore the filter limit and deliver queued messages even after the client closes.
      const deliver = conn.socket.onmessage!;
      for (const event of events) deliver({ data: JSON.stringify(['EVENT', sub, event]) });
      deliver({ data: JSON.stringify(['EOSE', sub]) });
      deliver({ data: JSON.stringify(['EVENT', sub, { id: 'late' }]) });
    };
    return r;
  }
  async function finish<T>(pending: Promise<T>) {
    await clock.advanceAsync(40);
    return pending;
  }
  return { net, clock, relay, finish };
}

describe('queryRelays response budgets', () => {
  it('counts copies before deduplication and exposes only completed relays in aggregate reads', async () => {
    const { net, relay, finish } = setup();
    const copy = { id: 'copy' };
    const bad = relay('wss://bad.test', [copy, copy, copy, copy]);
    const good = [{ id: 'one' }, { id: 'two' }];
    relay('wss://good.test', good);
    const result = await finish(queryRelays({}, { relays: net.urls, ws: net.ws, maxEvents: 2 }));
    expect(result.reachable).toBe(1);
    expect(result.events).toEqual(good);
    expect(result.perRelay[0]).toMatchObject({ ok: false, events: [copy, copy] });
    expect(result.perRelay[1]).toMatchObject({ ok: true, events: good });
    expect(bad.connections.size).toBe(0);
  });

  it('bounds unfiltered queries by default and counts malformed EVENTs before filtering', async () => {
    const { net, relay, finish } = setup();
    relay('wss://bad.test', [...Array(5000).fill(null), { id: 'overflow' }]);
    const result = await finish(queryRelays({}, { relays: net.urls, ws: net.ws }));
    expect(result.perRelay[0]).toMatchObject({ ok: false, events: [] });
    expect(result.reachable).toBe(0);
  });

  it('limits cumulative UTF-8 bytes even when each individual frame fits', async () => {
    const { net, relay, finish } = setup();
    const event = { id: 'é'.repeat(64) };
    relay('wss://bad.test', [event, event]);
    const result = await finish(queryRelays({}, { relays: net.urls, ws: net.ws, maxResponseBytes: 240 }));
    expect(result.reachable).toBe(0);
    expect(result.events).toEqual([]);
    expect(result.perRelay[0]).toMatchObject({ ok: false, events: [event] });
  });

  it('never publishes to a relay that exceeded the sync query limit, but checks its signed prefix', async () => {
    const { net, clock, relay, finish } = setup();
    const key = DeviceSync.newKey();
    const account = accountOf('game', key);
    const events: unknown[] = [null, null, null, null];
    const bad = relay('wss://bad.test', events);
    const good = net.add('wss://good.test');
    const sync = new DeviceSync<number>({
      app: 'game', clock, relays: net.urls, ws: net.ws, keyStorage: new MemoryStorage(), document: null,
      store: { read: () => 1, write() {} }, merge: (local) => local,
    });
    await finish(sync.link(key));
    expect(sync.status).toMatchObject({ state: 'ok', relays: 1 });
    expect(bad.stats.events).toBe(0);
    expect(good.stats.events).toBe(1);
    events.unshift(sealDoc(account, { v: 2, doc: 2 }, 1));
    expect((await finish(sync.syncNow())).state).toBe('outdated');
    expect(bad.stats.events).toBe(0);
    expect(good.stats.events).toBe(1);
  });
});
