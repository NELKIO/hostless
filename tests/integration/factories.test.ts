import { describe, expect, it } from 'vitest';
import { createHostAuthority, createReplica, createTurnMatch, HostlessError, joinRoom } from '../../src/connect.js';
import { MemoryStorage, openSeat, savedRole } from '../../src/index.js';
import { MemoryLocks } from '../../src/storage/locks.js';
import { FakeNostrNetwork } from '../../src/testing/fake-nostr-relay.js';
import { Mailbox } from '../../src/mailbox.js';
import { APP, CODE, world } from '../helpers.js';
import { raceTo } from '../engines.js';

const common = { app: APP, code: CODE, leaveOnPageHide: false, kdfIterations: 1000 };

describe('public session factories', () => {
  it('resolves saved roles by session and host pin, without acquiring a seat', async () => {
    const storage = new MemoryStorage();
    const locks = new MemoryLocks();
    const opts = { app: APP.id, room: CODE, storage, locks };
    const host = await openSeat({ ...opts, role: 'host' });
    const hint = host!.peerId.slice(0, 16).toUpperCase();
    const different = hint.startsWith('A') ? 'bbbbbbbb' : 'aaaaaaaa';
    expect(savedRole(APP.id, CODE, { storage, host: hint })).toBe('host');
    expect(savedRole(APP.id, CODE, { storage, host: different })).toBeNull();
    expect(savedRole(APP.id, CODE, { storage, session: 'authority' })).toBeNull();
    const guest = await openSeat({ ...opts, role: 'guest' });
    const authority = await openSeat({ ...opts, role: 'authority:guest' });
    expect(savedRole(APP.id, CODE, { storage })).toBe('host');
    expect(savedRole(APP.id, CODE, { storage, host: different })).toBe('guest');
    expect(savedRole(APP.id, CODE, { storage, session: 'authority' })).toBe('guest');
    expect(savedRole(APP.id, 'OTHER', { storage })).toBeNull();
    await Promise.all([host!.release(), guest!.release(), authority!.release()]);
  });

  it('snapshots seat identity inputs and the injected clock before async setup', async () => {
    const w = world();
    const opts = { ...common, app: { ...APP }, doc: 'first', clock: w.clock, storage: new MemoryStorage(), locks: new MemoryLocks(), paths: [w.net.path('direct')] };
    const pending = createReplica(opts);
    opts.doc = 'second';
    opts.code = 'MNPQRSTUVW';
    opts.app.id = 'other-game';
    const doc = await pending;
    expect([doc.doc, doc.room.code, doc.room.app.id]).toEqual(['first', CODE, APP.id]);
    expect(doc.seat?.record.createdAt).toBe(w.clock.now());
    expect(doc.seat?.record.role).toBe('replica:first');
    await Promise.all([doc.close(), w.run(500)]);
  });

  it('shares the same close operation with a synchronous stop listener', async () => {
    const w = world();
    const m = await createTurnMatch({ ...common, role: 'host', persist: false, engine: raceTo(3, 2), clock: w.clock,
      paths: [w.net.path('direct')], mailbox: false });
    let nested: Promise<void> | undefined;
    m.on('stop', () => { nested = m.close(); });
    const outer = m.close();
    await Promise.all([outer, w.run(500)]);
    expect(nested).toBe(outer);
    expect(m.room.status).toBe('closed');
  });

  it.each(['turn', 'authority'] as const)('never substitutes a volatile host for a pinned %s seat', async (session) => {
    const w = world();
    const storage = new MemoryStorage(), locks = new MemoryLocks();
    const role = session === 'turn' ? 'host' : 'authority:host';
    const seat = await openSeat({ app: APP.id, room: CODE, role, storage, locks });
    const host = seat!.peerId.slice(0, 16).toUpperCase();
    await seat!.release();
    expect(savedRole(APP.id, CODE, { storage, host, session })).toBe('host');
    const create = (manager: MemoryLocks | null) => {
      const opts = { ...common, storage, host, locks: manager, role: 'host' as const, paths: [w.net.path('direct')] };
      return session === 'turn' ? createTurnMatch({ ...opts, engine: raceTo(3, 2), mailbox: false }) :
        createHostAuthority({ ...opts, engine: { init: () => 1, apply: () => null } });
    };
    await expect(create(null)).rejects.toMatchObject({ code: 'host-mismatch' });
    const resumed = await create(locks);
    expect(resumed.room.peerId).toBe(seat!.peerId);
    await resumed.close();
  });

  it.each(['replica', 'authority', 'turn'])('does not replay a %s journal under a different protocol', async (kind) => {
    const w = world();
    const storage = new MemoryStorage(), locks = new MemoryLocks();
    const create = async (protocol: number | string) => {
      const opts = { ...common, app: { ...APP, protocol }, storage, locks, role: 'host' as const, paths: [w.net.path('direct')] };
      if (kind === 'turn') return createTurnMatch({ ...opts, engine: raceTo(3, 2), mailbox: false });
      if (kind === 'authority') return createHostAuthority({ ...opts, engine: { init: () => 1, apply: () => null } });
      return createReplica(opts);
    };
    const first = await create(1);
    if ('push' in first) first.push(5);
    if ('ready' in first) first.ready({ ok: true });
    await first.close();
    const before = storage.getItem(first.seat!.key);
    await expect(create('1')).rejects.toMatchObject({ code: 'protocol-mismatch' });
    expect(storage.getItem(first.seat!.key)).toBe(before);
    const restored = await create(1);
    expect(restored.room.peerId).toBe(first.room.peerId);
    await restored.close();
  });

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

  it('respects session options in the one-call helpers', async () => {
    const w = world();
    const opts = { ...common, persist: false, clock: w.clock, paths: [w.net.path('direct')], channel: 'paint', batchMs: 200, maxOps: 1 };
    const a = await createReplica(opts);
    const b = await createReplica(opts);
    await w.run(1000);
    const received: string[] = [];
    b.room.on('message', (m) => received.push(m.channel));
    expect(a.push(1)).not.toBeNull();
    expect(a.push(2)).toBeNull();
    await w.run(100);
    expect(b.size).toBe(0);
    await w.run(200);
    expect(b.size).toBe(1);
    expect(received).toContain('paint');
    await Promise.all([a.close(), b.close(), w.run(500)]);
  });

  it('routes turn and authority protocols on custom channels', async () => {
    const w = world();
    const opts = { ...common, persist: false, clock: w.clock, paths: [w.net.path('direct')] };
    const observer = await w.join({ media: ['direct'] });
    const channels = new Set<string>();
    observer.on('message', (m) => channels.add(m.channel));
    const turn = await createTurnMatch({ ...opts, channel: 'chess', role: 'guest', engine: raceTo(3, 2), mailbox: false });
    const host = await createHostAuthority({ ...opts, channel: 'race', role: 'host', engine: { init: () => 1, apply: () => null } });
    turn.ready({ ok: true });
    await w.run(2000);
    expect(channels).toEqual(new Set(['chess', 'race']));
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
