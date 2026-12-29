import { describe, expect, it } from 'vitest';
import { Mailbox } from '../../src/mailbox.js';
import { createPublicStats } from '../../src/stats.js';
import { MemoryStorage } from '../../src/storage/kv.js';
import { FakeNostrNetwork } from '../../src/testing/fake-nostr-relay.js';
import { ManualClock } from '../../src/util/timers.js';
import { world } from '../helpers.js';

it('Mailbox.get recovers a verified final even when its only holder disconnects before EOSE', async () => {
  const w = world();
  const author = await w.join();
  const recipient = await w.join();
  const net = new FakeNostrNetwork(w.clock);
  const relay = net.add('wss://holder.test');
  const opts = { secrets: author.secrets, now: () => w.clock.now(), relays: net.urls, ws: net.ws };
  const sender = new Mailbox({ ...opts, identity: author.identity });
  const reader = new Mailbox({ ...opts, identity: recipient.identity });
  const final = sender.seal('match', 42, [recipient.peerId]);
  const forged = { ...sender.seal('match', 99, [recipient.peerId]), sig: final.sig };
  relay.receive = (conn, text) => {
    const [, sub] = JSON.parse(text);
    for (const event of [forged, final]) conn.socket.onmessage!({ data: JSON.stringify(['EVENT', sub, event]) });
    relay.dropConnections();
  };
  const pending = reader.get(author.peerId, 'match');
  await w.run(20);
  expect(await pending).toBe(42);
});

function setup() {
  const clock = new ManualClock();
  const net = new FakeNostrNetwork(clock);
  const relay = net.add('wss://stats.test');
  const storage = new MemoryStorage();
  const options = () => ({ app: 'game', clock, storage, locks: null, relays: net.urls, ws: net.ws });
  async function run<T>(pending: Promise<T>) {
    await clock.advanceAsync(20);
    return pending;
  }
  return { net, relay, clock, options, run };
}

describe('PublicStats', () => {
  it('retries the original partial publication without replacing newer progress from another tab', async () => {
    const { net, relay, clock, options, run } = setup();
    const other = net.add('wss://recovering.test', { down: true });
    let games = 5;
    const first = createPublicStats({ ...options(), report: () => ({ games }) });
    const second = createPublicStats({ ...options(), report: () => ({ games: 6 }) });
    expect(await run(first.publish())).toBe(1);
    const original = relay.stored[0];
    clock.advance(1000);
    expect(await run(second.publish())).toBe(1);
    const newer = relay.stored[0];
    other.behaviour.down = false;
    for (let i = 0; i < 2; i++) {
      clock.advance(1000);
      await run(first.publish());
      expect(relay.stored).toEqual([newer]);
      expect(other.stored).toEqual([original]);
      expect(await run(first.totals())).toMatchObject({ players: 1, sums: { games: 6 } });
    }
    games = 7;
    expect(await run(first.publish())).toBe(2);
    expect(await run(first.totals())).toMatchObject({ players: 1, sums: { games: 7 } });
  });

  it('allows a larger per-relay byte budget for totals without counting partial responses', async () => {
    const { relay, options, run } = setup();
    const report = () => ({ games: 1 });
    const small = createPublicStats({ ...options(), report, maxResponseBytes: 800 });
    const large = createPublicStats({ ...options(), report, maxResponseBytes: 2000, storage: new MemoryStorage() });
    await run(Promise.all([small.publish(), large.publish()]));
    expect(relay.stored).toHaveLength(2);
    expect((await run(small.totals())).players).toBe(0);
    expect(small.reachable).toBe(0);
    expect((await run(large.totals())).players).toBe(2);
    expect(large.reachable).toBe(1);
  });

  it('requests the configured number of reports per relay', async () => {
    const { options, run } = setup();
    const report = () => ({ games: 1 });
    const stats = createPublicStats({ ...options(), report, maxEvents: 1 });
    const other = createPublicStats({ ...options(), report, storage: new MemoryStorage() });
    await run(Promise.all([stats.publish(), other.publish()]));
    expect((await run(stats.totals())).players).toBe(1);
    expect(stats.reachable).toBe(1);
  });
});
