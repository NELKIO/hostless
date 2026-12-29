import { describe, expect, it } from 'vitest';
import { generateSecret } from '../../src/crypto/schnorr.js';
import { signEvent, type NostrEvent } from '../../src/nostr/event.js';
import { createPublicStats, STATS_KIND, totalOf, type Report } from '../../src/stats.js';
import { MemoryStorage } from '../../src/storage/kv.js';
import { MemoryLocks, type LockManagerLike } from '../../src/storage/locks.js';
import { FakeNostrNetwork } from '../../src/testing/fake-nostr-relay.js';
import { ManualClock } from '../../src/util/timers.js';

function setup(report: () => Report) {
  const clock = new ManualClock();
  const network = new FakeNostrNetwork(clock);
  const relay = network.add('wss://stats.test');
  const storage = new MemoryStorage();
  const make = (locks: LockManagerLike | null = null, store = storage) =>
    createPublicStats({ app: 'game', report, storage: store, clock, locks, relays: network.urls, ws: network.ws });
  async function run<T>(op: Promise<T>) {
    await clock.advanceAsync(20);
    return op;
  }
  return { stats: make(), make, clock, relay, network, storage, run };
}

describe('PublicStats', () => {
  it('retries an unchanged report after one of the relays recovers', async () => {
    const { make, network, run } = setup(() => ({ games: 1 }));
    const other = network.add('wss://other.test', { down: true });
    const stats = make();
    expect(await run(stats.publish())).toBe(1);
    other.behaviour.down = false;
    expect(await run(stats.publish())).toBe(2);
    expect(other.stored).toHaveLength(1);
    expect(await run(stats.publish())).toBe(0);
  });

  it('does not rotate the signing key after a transient storage read failure', async () => {
    let games = 3;
    const { stats, storage, run } = setup(() => ({ games }));
    expect(await run(stats.publish())).toBe(1);
    storage.failReads = true;
    games++;
    expect(await run(stats.publish())).toBe(0);
    storage.failReads = false;
    expect(await run(stats.publish())).toBe(1);
    expect(await run(stats.totals())).toMatchObject({ players: 1, sums: { games: 4 } });
  });

  it('serializes first key creation and rechecks storage under the lock', async () => {
    const { storage, make, relay, run } = setup(() => ({ games: 1 }));
    const locks = new MemoryLocks();
    const key = 'hostless:game:stats-key';
    const write = storage.setItem.bind(storage);
    const writesUnderLock: boolean[] = [];
    storage.setItem = (k, value) => {
      if (k === key) writesUnderLock.push(locks.isHeld(key));
      write(k, value);
    };
    await run(Promise.all([make(locks).publish(), make(locks).publish()]));
    expect(writesUnderLock).toEqual([true]);
    expect(relay.stored).toHaveLength(1);
    expect(locks.isHeld(key)).toBe(false);
  });

  it('keeps publication order when reports change while the first key is being created', async () => {
    let games = 1;
    const { make, run } = setup(() => ({ games }));
    const stats = make(new MemoryLocks());
    const first = stats.publish();
    games++;
    await run(Promise.all([first, stats.publish()]));
    expect(await run(stats.totals())).toMatchObject({ players: 1, sums: { games: 2 } });
  });

  it('replaces reports within one second and when the clock rolls back', async () => {
    let games = 1;
    const { stats, clock, relay, run } = setup(() => ({ games }));
    const start = Math.floor(clock.now() / 1000);
    expect(await run(stats.publish())).toBe(1);
    games++;
    expect(await run(stats.publish())).toBe(1);
    expect(relay.stored[0].created_at).toBe(start + 1);
    clock.advance(-1000);
    games++;
    expect(await run(stats.publish())).toBe(1);
    expect(await run(stats.totals())).toMatchObject({ players: 1, sums: { games: 3 } });
  });

  it.each([0, 1])('does not cache a superseded report (%i other relays took it)', async (otherRelays) => {
    let games = 1;
    const { stats, clock, network, make, run } = setup(() => ({ games }));
    await run(stats.publish());
    if (otherRelays) network.add('wss://other.test');
    const reloaded = make();
    clock.advance(-1000);
    games++;
    expect(await run(reloaded.publish())).toBe(otherRelays);
    clock.advance(2000);
    expect(await run(reloaded.publish())).toBe(1 + otherRelays);
    expect(await run(reloaded.publish())).toBe(0);
    expect(await run(reloaded.totals())).toMatchObject({ players: 1, sums: { games: 2 } });
  });

  it('reports the reachable relay count separately from totals, even with no events', async () => {
    const { network, relay, make, run } = setup(() => ({}));
    const second = network.add('wss://second.test');
    const stats = make();
    expect(stats.reachable).toBe(0);
    expect(await run(stats.totals())).toEqual({ players: 0, sums: {}, maps: {}, updatedAt: null });
    expect(stats.reachable).toBe(2);
    second.behaviour.down = true;
    await run(stats.totals());
    expect(stats.reachable).toBe(1);
    relay.behaviour.down = true;
    await run(stats.totals());
    expect(stats.reachable).toBe(0);
  });

  it('preserves prototype names in report fields and nested sums', async () => {
    const report = () => ({ toString: 1, ['__proto__']: 2, constructor: { ['__proto__']: 3, toString: 4 } });
    const { stats, make, run } = setup(report);
    const other = make(null, new MemoryStorage());
    await run(Promise.all([stats.publish(), other.publish()]));
    const totals = await run(stats.totals());
    expect(totals.sums).toEqual({ toString: 2, ['__proto__']: 4 });
    expect(totals.maps).toEqual({ constructor: { ['__proto__']: 6, toString: 8 } });
  });

  it('enforces the same 20,000-character limit when publishing and reading', async () => {
    const map = Object.fromEntries(Array.from({ length: 180 }, (_, i) => [`counter${i}`.padEnd(50, 'x'), 1]));
    const report: Report = { a: map, b: { ...map } };
    const { stats, relay, run } = setup(() => report);
    report.extra = { ['a'.repeat(55)]: 1, ['b'.repeat(55)]: 1, ['c'.repeat(52)]: 1 };
    expect(JSON.stringify(report)).toHaveLength(20_000);
    expect(await run(stats.publish())).toBe(1);
    expect((await run(stats.totals())).players).toBe(1);
    report.extra['a'.repeat(55)] = 10;
    const content = JSON.stringify(report);
    expect(content).toHaveLength(20_001);
    expect(await run(stats.publish())).toBe(0);
    expect(relay.stats.events).toBe(1);
    const oversized = signEvent(generateSecret(), { kind: STATS_KIND, created_at: 1, tags: [['d', stats.d]], content });
    expect(totalOf([oversized], stats.d).players).toBe(0);
  });
});

describe('totalOf', () => {
  const author = generateSecret();
  const signed = (created_at: number, content: string) => signEvent(author, { kind: STATS_KIND, created_at, tags: [['d', 'stats']], content });

  it('ignores malformed relay events before touching their tags or sorting', () => {
    const valid = signed(1, '{"games":3}');
    const broken = { ...valid, tags: [null] } as unknown as NostrEvent;
    expect(totalOf([broken, valid], 'stats')).toMatchObject({ players: 1, sums: { games: 3 } });
  });

  it('falls back to the newest verified, parseable, valid report per author', () => {
    const events = [signed(1, '{"games":1}'), signed(2, '{"games":3}'), signed(3, '{"games":-1}'), signed(4, '{')];
    const forged = { ...events[0], created_at: 5 };
    expect(totalOf([...events, forged], 'stats')).toEqual({ players: 1, sums: { games: 3 }, maps: {}, updatedAt: 2000 });
  });
});
