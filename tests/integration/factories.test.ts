import { describe, expect, it } from 'vitest';
import { createHostAuthority, createTurnMatch, HostlessError, joinRoom } from '../../src/connect.js';
import { MemoryStorage } from '../../src/storage/kv.js';
import { MemoryLocks } from '../../src/storage/locks.js';
import { FakeNostrNetwork } from '../../src/testing/fake-nostr-relay.js';
import { Mailbox } from '../../src/mailbox.js';
import { APP, CODE, world } from '../helpers.js';
import { raceTo } from '../engines.js';

const common = { app: APP, code: CODE, leaveOnPageHide: false, kdfIterations: 1000 };

describe('public session factories', () => {
  it('distinguishes no-path from seat-busy', async () => {
    for (const paths of [[], [async () => { throw Error('unavailable'); }]]) {
      await expect(joinRoom({ ...common, paths })).rejects.toMatchObject({ name: 'HostlessError', code: 'no-path' });
    }
  });

  it('closes paths and releases the lock when initialization throws', async () => {
    const w = world();
    const opts = { ...common, role: 'host' as const, storage: new MemoryStorage(), locks: new MemoryLocks(), paths: [w.net.path('relay')] };
    await expect(createHostAuthority({ ...opts, engine: { init: () => { throw Error('init'); }, apply: () => null } })).rejects.toThrow('init');
    const retry = await createHostAuthority({ ...opts, engine: { init: () => 1, apply: () => null } });
    await expect(createHostAuthority({ ...opts, engine: { init: () => 1, apply: () => null } })).rejects.toBeInstanceOf(HostlessError);
    await retry.close();
  });

  it('passes sufficient capacity to paths for large matches and authority rooms', async () => {
    const w = world();
    const sizes: number[] = [];
    const opts = { ...common, role: 'host' as const, persist: false, clock: w.clock,
      paths: [(ctx: import('../../src/paths/types.js').PathContext) => { sizes.push(ctx.maxPeers); return w.net.path('direct')(ctx); }] };
    const turn = await createTurnMatch({ ...opts, seats: 9, engine: raceTo(3, 9), mailbox: false });
    const host = await createHostAuthority({ ...opts, engine: { init: () => 0, apply: () => null } });
    expect(sizes).toEqual([9, 16]);
    await Promise.all([turn.close(), host.close(), w.run(500)]);
  });

  it('starts a nine-seat game with the default factory capacity', async () => {
    const w = world();
    const opts = { ...common, persist: false, clock: w.clock, paths: [w.net.path('relay')], seats: 9, engine: raceTo(3, 9), mailbox: false };
    await expect(createTurnMatch({ ...opts, role: 'host', maxPeers: 8 })).rejects.toThrow('maxPeers');
    const matches = await Promise.all(Array.from({ length: 9 }, (_, i) => createTurnMatch({ ...opts, role: i ? 'guest' : 'host' })));
    for (const match of matches) match.ready({ ok: true });
    await w.run(4000);
    expect(matches[0].seats).toHaveLength(9);
    for (const match of matches) {
      expect(match.phase).toBe('playing');
      expect(match.matchId).toBe(matches[0].matchId);
    }
    await Promise.all([...matches.map((m) => m.close()), w.run(500)]);
  });

  it('recovers a one-move final offline when the guest could not persist it', async () => {
    const w = world();
    const net = new FakeNostrNetwork(w.clock);
    const relays = ['wss://final.test'];
    net.add(relays[0]);
    const opts = { ...common, paths: [w.net.path('direct')], clock: w.clock, engine: raceTo(1, 2), nostr: { ws: net.ws }, mailboxRelays: relays };
    const open = { ...opts, role: 'guest' as const, storage: new MemoryStorage(), locks: new MemoryLocks() };
    const host = await createTurnMatch({ ...opts, role: 'host', persist: false });
    const guest = await createTurnMatch(open);
    host.ready({ ok: true }); guest.ready({ ok: true });
    await w.run(2000);
    open.storage.failWrites = true;
    expect(host.move(1)).toBe(true);
    await w.run(1000);
    expect(guest.phase).toBe('finished');
    await Promise.all([host.close(), guest.close(), w.run(500)]);
    open.storage.failWrites = false;
    const restored = await createTurnMatch(open);
    await w.run(3000);
    expect(restored.result).toEqual(host.result);
    await Promise.all([restored.close(), w.run(500)]);
  });

  it('flushes an immediate final on close, and replays only unsettled results after await', async () => {
    const w = world();
    const net = new FakeNostrNetwork(w.clock);
    const relays = ['wss://final.test'];
    net.add(relays[0]);
    const opts = { ...common, paths: [w.net.path('direct')], clock: w.clock, engine: raceTo(1, 2), nostr: { ws: net.ws }, mailboxRelays: relays };
    const open = { ...opts, role: 'host' as const, storage: new MemoryStorage(), locks: new MemoryLocks() };
    const host = await createTurnMatch(open);
    const guest = await createTurnMatch({ ...opts, role: 'guest', persist: false });
    host.ready({ ok: true });
    guest.ready({ ok: true });
    await w.run(2000);
    w.net.freeze('direct', guest.room.peerId);
    expect(host.move(1)).toBe(true);
    await Promise.all([host.close(), w.run(500)]);
    const box = new Mailbox({ secrets: guest.room.secrets, identity: guest.room.identity, now: () => w.clock.now() });
    const event = net.get(relays[0]).stored[0];
    expect(box.open(event, host.room.peerId, host.matchId!)).toMatchObject({ len: 1 });
    const results: boolean[] = [];
    for (let i = 0; i < 2; i++) {
      const restored = await createTurnMatch(open);
      restored.on('result', (r) => { results.push(r.settled); restored.settle(); });
      await w.run(100);
      expect(results).toEqual([false]);
      await Promise.all([restored.close(), w.run(500)]);
    }
    await Promise.all([guest.close(), w.run(500)]);
  });
});
