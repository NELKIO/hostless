import { describe, expect, it } from 'vitest';
import { collect, world } from '../helpers.js';
import { FakeNostrNetwork } from '../../src/testing/fake-nostr-relay.js';
import { nostrPath, NostrPath, type NostrPathOptions } from '../../src/paths/nostr.js';
import { publishEvent, queryRelays } from '../../src/nostr/pool.js';
import { signEvent, verifyEvent } from '../../src/nostr/event.js';
import { generateSecret } from '../../src/crypto/schnorr.js';
import type { Room } from '../../src/room/room.js';

const URLS = ['wss://r1.test', 'wss://r2.test', 'wss://r3.test'];

function setup(behaviours: Record<string, object> = {}) {
  const w = world({ media: {} });
  const fake = new FakeNostrNetwork(w.clock);
  for (const url of URLS) fake.add(url, (behaviours as Record<string, object>)[url] ?? {});
  const join = (relays = URLS, options: NostrPathOptions = {}) => w.join({ paths: [nostrPath({ relays, ws: fake.ws, ...options })] });
  const nostrOf = (room: Room) => (room as unknown as { paths: NostrPath[] }).paths[0];
  return { w, fake, join, nostrOf };
}

describe('nostr event utils and pool', () => {
  it('signs and verifies NIP-01 events', () => {
    const e = signEvent(generateSecret(), { kind: 1, created_at: 1, tags: [], content: 'x' });
    expect(verifyEvent(e)).toBe(true);
    expect(verifyEvent({ ...e, content: 'y' })).toBe(false);
    expect(verifyEvent({ ...e, sig: '0'.repeat(128) })).toBe(false);
  });

  it('publishes and queries stored events across relays', async () => {
    const fake = new FakeNostrNetwork();
    for (const url of URLS) fake.add(url, { latency: 1 });
    fake.get(URLS[2]).behaviour.down = true;
    const secret = generateSecret();
    const now = Math.floor(Date.now() / 1000);
    const first = signEvent(secret, { kind: 30078, created_at: now - 10, tags: [['d', 'doc']], content: 'v1' });
    const second = signEvent(secret, { kind: 30078, created_at: now, tags: [['d', 'doc']], content: 'v2' });
    expect((await publishEvent(first, { relays: URLS, ws: fake.ws, timeoutMs: 500 })).accepted).toBe(2);
    expect((await publishEvent(second, { relays: URLS, ws: fake.ws, timeoutMs: 500 })).accepted).toBe(2);
    const res = await queryRelays({ kinds: [30078], authors: [first.pubkey], '#d': ['doc'] }, { relays: URLS, ws: fake.ws, timeoutMs: 500 });
    expect(res.reachable).toBe(2);
    expect(res.events.map((e) => e.content)).toEqual(['v2']);
  });

  it('collapses reordered event copies but keeps different copies with the same id', async () => {
    const fake = new FakeNostrNetwork();
    const event = signEvent(generateSecret(), { kind: 1, created_at: 1, tags: [], content: 'original' });
    const { id, ...rest } = event;
    fake.add(URLS[0]).stored.push(event);
    fake.add(URLS[1]).stored.push({ id, ...rest });
    fake.add(URLS[2]).stored.push({ ...event, content: 'different' });
    const result = await queryRelays({ ids: [id] }, { relays: URLS, ws: fake.ws });
    expect(result.perRelay.map((r) => r.events.length)).toEqual([1, 1, 1]);
    expect(result.events.map((e) => e.content)).toEqual(['original', 'different']);
  });

  it('does not count the same relay twice when publishing or querying', async () => {
    const fake = new FakeNostrNetwork();
    fake.add(URLS[0]);
    const opts = { relays: [URLS[0], URLS[0]], ws: fake.ws };
    const event = signEvent(generateSecret(), { kind: 1, created_at: 1, tags: [], content: 'one' });
    const pub = await publishEvent(event, opts);
    const query = await queryRelays({ ids: [event.id] }, opts);
    expect([pub.accepted, query.reachable]).toEqual([1, 1]);
  });

  it('honours NIP-40 expiration', async () => {
    const fake = new FakeNostrNetwork();
    fake.add(URLS[0], { latency: 1 });
    const now = Math.floor(Date.now() / 1000);
    const expired = signEvent(generateSecret(), { kind: 30078, created_at: now, tags: [['d', 'x'], ['expiration', String(now - 1)]], content: '' });
    const res = await publishEvent(expired, { relays: [URLS[0]], ws: fake.ws, timeoutMs: 500 });
    expect(res.accepted).toBe(0);
    expect(res.replies[0].message).toMatch(/expired/);
  });
});

describe('nostr path', () => {
  it('links two rooms over relays only', async () => {
    const { w, join } = setup();
    const a = await join();
    const b = await join();
    const got = collect(b);
    await w.run(4000);
    expect(a.getPeers()).toHaveLength(1);
    a.send(b.peerId, { over: 'nostr' });
    await w.run(1500);
    expect(got).toEqual([{ over: 'nostr' }]);
    expect(a.getPeer(b.peerId)?.route).toBe('relay');
  });

  it('delivers full segments and subsequent ordered messages across different outbound frame limits', async () => {
    const { w, fake, join } = setup();
    const a = await w.join({ paths: [nostrPath({ relays: [URLS[0]], ws: fake.ws, maxFrame: 2400 })], link: { compressAbove: Infinity } });
    const b = await join([URLS[0]], { maxFrame: 2399 });
    const got = collect(b);
    await w.run(4000);
    const large = 'x'.repeat(3000);
    expect(a.send(b.peerId, large)).toBe(true);
    expect(a.send(b.peerId, 'after')).toBe(true);
    await w.run(4000);
    expect(got).toEqual([large, 'after']);
    expect(a.delivered(b.peerId)).toBe(true);
  });

  it('detects a frozen socket even when traffic evicts pending events before their OK deadline', async () => {
    const { w, fake, join, nostrOf } = setup({ [URLS[0]]: { freezeAfterBytes: 1, verify: false } });
    const relay = fake.get(URLS[0]);
    const path = nostrOf(await join([relay.url]));
    await w.run(100);
    relay.behaviour.freezeAfterBytes = null;
    for (let i = 0; i < 400; i++) {
      path.send('peer', Uint8Array.of(i >> 8, i));
      w.clock.advance(5);
    }
    expect(relay.stats.connections).toBe(2);
    expect(relay.stats.accepted).toBeGreaterThan(0);
  });

  it('carries a long exchange through relays that freeze connections (DPI)', async () => {
    const { w, fake, join, nostrOf } = setup({
      [URLS[0]]: { freezeAfterBytes: 12_000 },
      [URLS[1]]: { freezeAfterBytes: 16_000 },
      [URLS[2]]: { down: true },
    });
    const a = await join();
    const b = await join();
    const got = collect<number>(b);
    const back = collect<number>(a);
    await w.run(5000);
    expect(a.getPeers()).toHaveLength(1);
    for (let i = 0; i < 150; i++) {
      a.send(b.peerId, i);
      if (i % 2) b.send(a.peerId, i);
      await w.run(150);
    }
    await w.run(30_000);
    expect(got).toEqual(Array.from({ length: 150 }, (_, i) => i));
    expect(back).toEqual(Array.from({ length: 75 }, (_, i) => i * 2 + 1));
    expect(fake.get(URLS[0]).stats.freezes + fake.get(URLS[1]).stats.freezes).toBeGreaterThan(3);
    const status = nostrOf(a).status() as { relays: { freezes: number }[] };
    expect(status.relays.some((r) => r.freezes > 0)).toBe(true);
  });

  it('drops relays that refuse us and keeps going on the others', async () => {
    const { w, join, nostrOf } = setup({ [URLS[0]]: { refuse: 'blocked: not on the allow list' } });
    const a = await join();
    const b = await join();
    const got = collect<number>(b);
    await w.run(5000);
    for (let i = 0; i < 20; i++) a.send(b.peerId, i);
    await w.run(10_000);
    expect(got).toHaveLength(20);
    const relays = (nostrOf(a).status() as { relays: { url: string; dead: string | null }[] }).relays;
    expect(relays.find((r) => r.url === URLS[0])?.dead).toMatch(/blocked/);
  });

  it('drops relays that keep rate-limiting', async () => {
    const { w, join, nostrOf } = setup({ [URLS[1]]: { rateLimitEvery: 2 } });
    const a = await join();
    const b = await join();
    await w.run(5000);
    for (let i = 0; i < 30; i++) {
      a.send(b.peerId, i);
      await w.run(100);
    }
    await w.run(5000);
    const relays = (nostrOf(a).status() as { relays: { url: string; dead: string | null }[] }).relays;
    expect(relays.find((r) => r.url === URLS[1])?.dead).toMatch(/rate-limited/);
  });

  it('drops relays that close the subscription', async () => {
    const { w, join, nostrOf } = setup({ [URLS[2]]: { closeSubscriptions: 'auth-required: sign in' } });
    const a = await join();
    await w.run(3000);
    const relays = (nostrOf(a).status() as { relays: { url: string; dead: string | null }[] }).relays;
    expect(relays.find((r) => r.url === URLS[2])?.dead).toMatch(/subscription closed/);
  });

  it('reconnects after a relay restart', async () => {
    const { w, fake, join } = setup();
    const a = await join([URLS[0]]);
    const b = await join([URLS[0]]);
    const got = collect<string>(b);
    await w.run(4000);
    fake.get(URLS[0]).dropConnections();
    a.send(b.peerId, 'after restart');
    await w.run(20_000);
    expect(got).toEqual(['after restart']);
  });

  it.each([300, 3000])('keeps a successful hop when the original closes during a %i ms replacement dial', async (latency) => {
    const { w, fake, join, nostrOf } = setup({ [URLS[0]]: { freezeAfterBytes: 1 } });
    const relay = fake.get(URLS[0]);
    const path = nostrOf(await join([relay.url]));
    await w.run(100);
    relay.behaviour.freezeAfterBytes = null;
    relay.behaviour.latency = latency;
    await w.run(1900); // watchdog started the hop at 1875 ms
    expect(relay.stats.freezes).toBe(1);
    relay.dropConnections();
    relay.behaviour.latency = 2;
    await w.run(6000);
    expect(relay.stats.connections).toBe(2);
    expect(relay.connections.size).toBe(1);
    const frames: Uint8Array[] = [];
    path.events.on('frame', (frame) => frames.push(frame));
    const sent = Uint8Array.of(42);
    path.send(null, sent);
    await w.run(100);
    expect(frames).toEqual([sent]);
    path.close();
    expect(relay.connections.size).toBe(0);
  });

  it.each(['stalled dial', 'failed initial REQ', 'failed replacement REQ'])('retries a %s and delivers traffic', async (failure) => {
    const { w, fake, join, nostrOf } = setup();
    const relay = fake.get(URLS[0]);
    const hop = failure === 'failed replacement REQ';
    if (hop) relay.behaviour.freezeAfterBytes = 1;
    let attempts = 0;
    const a = await join([relay.url], {
      connectTimeoutMs: 1000,
      ws: (url) => {
        const fail = ++attempts === (hop ? 2 : 1);
        if (fail && failure === 'stalled dial') relay.behaviour.latency = 60_000;
        const socket = fake.ws(url);
        relay.behaviour.latency = 2;
        if (fail && failure !== 'stalled dial') {
          socket.send = () => {
            throw new Error('REQ failed');
          };
        }
        return socket;
      },
    });
    await w.run(100);
    relay.behaviour.freezeAfterBytes = null;
    const b = await join([relay.url]);
    const got = collect(b);
    await w.run(8000);
    expect(attempts).toBe(hop ? 3 : 2);
    expect(nostrOf(a).up).toBe(true);
    expect(a.send(b.peerId, 'recovered')).toBe(true);
    await w.run(3000);
    expect(got).toEqual(['recovered']);
    expect(relay.connections.size).toBe(2);
  });

  it('includes a recovered relay in discovery even with enough never-frozen relays', async () => {
    const { w, fake, join } = setup({ [URLS[0]]: { freezeAfterBytes: 1 } });
    const relay = fake.get(URLS[0]);
    await join();
    await w.run(100);
    expect(relay.stats.freezes).toBe(1);
    relay.behaviour.freezeAfterBytes = null;
    await w.run(2500);
    expect(relay.stats.connections).toBe(2);
    const before = relay.stats.events;
    await w.run(6000);
    expect(relay.stats.events).toBeGreaterThan(before);
  });

  it('leaves standby relays idle when one healthy relay meets maxRelays', async () => {
    const { w, fake, join } = setup();
    await join(URLS, { maxRelays: 1 });
    await w.run(7000);
    expect(URLS.map((url) => fake.get(url).connections.size)).toEqual([1, 0, 0]);
  });

  it('suspends a slow dial on promotion and can recover it when the standby fails', async () => {
    const { w, fake, join, nostrOf } = setup({ [URLS[0]]: { latency: 7000 } });
    const path = nostrOf(await join(URLS.slice(0, 2), { maxRelays: 1 }));
    const first = fake.get(URLS[0]);
    const standby = fake.get(URLS[1]);
    await w.run(7500);
    expect([first.connections.size, standby.connections.size]).toEqual([0, 1]);
    first.behaviour.latency = 2;
    standby.behaviour.refuse = 'blocked: no access';
    path.send(null, Uint8Array.of(42));
    await w.run(1000);
    expect([first.connections.size, standby.connections.size]).toEqual([1, 0]);
    expect(path.hint()).toBe(1);
  });

  it('does not reconnect a displaced retry behind a healthy standby', async () => {
    const { w, fake, join } = setup();
    await join(URLS.slice(0, 2), { maxRelays: 1 });
    await w.run(7000); // past the initial promotion check
    const first = fake.get(URLS[0]);
    first.behaviour.down = true;
    first.dropConnections();
    await w.run(7500);
    expect(fake.get(URLS[1]).connections.size).toBe(1);
    first.behaviour.down = false;
    await w.run(15_000);
    expect(URLS.map((url) => fake.get(url).connections.size)).toEqual([0, 1, 0]);
  });

  it.each([
    { name: 'shorter list', a: URLS.slice(0, 2), b: [URLS[1]], fanout: 2, down: false },
    { name: 'reordered list with an unavailable relay', a: URLS, b: [URLS[2], URLS[1]], fanout: 1, down: true },
  ])('delivers both ways despite misleading hints from a $name', async ({ a, b, fanout, down }) => {
    const { w, join } = setup({ [URLS[1]]: { down } });
    const first = await join(a, { fanout });
    const second = await join(b, { fanout });
    const got = collect(second);
    const back = collect(first);
    await w.run(6000);
    expect(first.send(second.peerId, 'forward')).toBe(true);
    expect(second.send(first.peerId, 'reverse')).toBe(true);
    await w.run(10_000);
    expect(got).toEqual(['forward']);
    expect(back).toEqual(['reverse']);
  });

  it('uses the hinted relay and rotates the other fanout slot across the remaining relays', async () => {
    const { w, fake, join, nostrOf } = setup();
    const path = nostrOf(await join());
    await w.run(100);
    const before = URLS.map((url) => fake.get(url).stats.events);
    for (let i = 0; i < 4; i++) {
      path.setPeerHint('peer', 2); // a fresh hello must not reset the rotation
      path.send('peer', Uint8Array.of(i));
    }
    await w.run(100);
    expect(URLS.map((url, i) => fake.get(url).stats.events - before[i])).toEqual([2, 4, 2]);
  });

  it('reaches peers that share only some relays', async () => {
    const { w, join } = setup();
    const a = await join([URLS[0], URLS[1]]);
    const b = await join([URLS[1], URLS[2]]);
    const got = collect<number>(b);
    await w.run(6000);
    for (let i = 0; i < 10; i++) a.send(b.peerId, i);
    await w.run(5000);
    expect(got).toEqual(Array.from({ length: 10 }, (_, i) => i));
  });

  it('retries a frozen socket after a replacement factory throws', async () => {
    const { w, fake, join, nostrOf } = setup({ [URLS[0]]: { freezeAfterBytes: 1 } });
    let attempts = 0;
    const path = nostrOf(await join([URLS[0]], {
      ws: (url) => {
        if (++attempts === 2 || attempts === 3) throw new Error('temporarily unavailable');
        return fake.ws(url);
      },
    }));
    await w.run(100);
    fake.get(URLS[0]).behaviour.freezeAfterBytes = null;
    await w.run(12_000);
    expect(path.up).toBe(true);
    expect(attempts).toBe(4);
    expect(fake.get(URLS[0]).stats.accepted).toBeGreaterThan(0);
  });

  it('recovers when an open socket throws on EVENT and still closes it if CLOSE throws', async () => {
    const { w, fake, join, nostrOf } = setup();
    const relay = fake.get(URLS[0]);
    const path = nostrOf(await join([relay.url]));
    await w.run(100);
    const [conn] = relay.connections;
    conn.socket.send = () => { throw new Error('broken socket'); };
    path.send(null, Uint8Array.of(42));
    await w.run(5000);
    expect(relay.stats.connections).toBe(2);
    expect(relay.connections.size).toBe(1);
    const [replacement] = relay.connections;
    replacement.socket.send = conn.socket.send;
    path.close();
    expect(relay.connections.size).toBe(0);
  });

  it('cancels standby and dial timers on leave without waiting for a close event', async () => {
    const { w, join } = setup();
    const a = await join([URLS[0]], { ws: () => ({ readyState: 0, send() {}, close() {}, onopen: null, onmessage: null, onclose: null, onerror: null }) });
    const leaving = a.leave();
    await w.run(200);
    await leaving;
    expect(w.clock.pending).toBe(0);
  });

  it('does not let a corrupted event on one relay suppress a valid copy on another', async () => {
    const { w, fake, join, nostrOf } = setup();
    const path = nostrOf(await join());
    await w.run(100);
    const frames: Uint8Array[] = [];
    path.events.on('frame', (frame) => frames.push(frame));
    const [conn] = fake.get(URLS[0]).connections;
    const [sub] = conn.subs.values();
    const topic = (sub.filters[0]['#t'] as string[])[0];
    const event = signEvent(generateSecret(), { kind: 25050, created_at: Math.floor(w.clock.now() / 1000), tags: [['t', topic]], content: 'Kg==' });
    conn.push(['EVENT', sub.id, { ...event, content: 'AQ==' }]);
    const [other] = fake.get(URLS[1]).connections;
    other.push(['EVENT', sub.id, event]);
    await w.run(100);
    expect(frames).toEqual([Uint8Array.of(42)]);
  });

  it('reports when no relay is reachable', async () => {
    const { w, fake, join } = setup();
    for (const url of URLS) fake.get(url).behaviour.down = true;
    const a = await join();
    const errors: string[] = [];
    a.on('path', (p) => p.error && errors.push(p.error));
    await w.run(13_000);
    expect(errors.some((e) => e.startsWith('unreachable'))).toBe(true);
    expect(a.status).toBe('connecting');
  });
});
