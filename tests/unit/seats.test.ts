import { describe, expect, it } from 'vitest';
import { listSeats, openSeat, pruneSeats } from '../../src/storage/seats.js';
import { MemoryStorage } from '../../src/storage/kv.js';
import { MemoryLocks, type LockManagerLike } from '../../src/storage/locks.js';

const base = () => ({ app: 'game', room: 'ROOMCODE01', storage: new MemoryStorage(), locks: new MemoryLocks() });

const denied: LockManagerLike = {
  request: async () => {
    const e = new Error('denied');
    e.name = 'SecurityError';
    throw e;
  },
};

describe('seats', () => {
  it('keep the identity and journal across a reload', async () => {
    const o = base();
    const s1 = (await openSeat<{ moves: number[] }>(o))!;
    expect(s1.persistent).toBe(true);
    expect(s1.commit({ moves: [1, 2] })).toBe(true);
    const id = s1.peerId;
    await s1.release();
    const s2 = (await openSeat<{ moves: number[] }>(o))!;
    expect(s2.peerId).toBe(id);
    expect(s2.journal).toEqual({ moves: [1, 2] });
  });

  it('a second tab cannot open a held seat', async () => {
    const o = base();
    const s1 = await openSeat(o);
    expect(s1).not.toBeNull();
    // another tab: same storage and lock manager, different page scope is modelled by a fresh
    // storage object view over the same data
    expect(await openSeat(o)).toBeNull();
    await s1!.release();
    expect(await openSeat(o)).not.toBeNull();
  });

  it('different roles and rooms are separate seats', async () => {
    const o = base();
    const host = (await openSeat({ ...o, role: 'host' }))!;
    const guest = (await openSeat({ ...o, role: 'guest' }))!;
    const other = (await openSeat({ ...o, room: 'ROOMCODE02' }))!;
    expect(new Set([host.peerId, guest.peerId, other.peerId]).size).toBe(3);
  });

  it('never persists a key without a lock', async () => {
    const o = { ...base(), locks: null };
    const s = (await openSeat(o))!;
    expect(s.persistent).toBe(false);
    expect(o.storage.length).toBe(0);
    expect(s.commit({ x: 1 })).toBe(true); // nothing durable exists, nothing to protect
  });

  it('treats denied locks like missing ones', async () => {
    const o = { ...base(), locks: denied };
    const s = (await openSeat(o))!;
    expect(s.persistent).toBe(false);
  });

  it('works without storage at all (private mode), volatile', async () => {
    const s = (await openSeat({ app: 'game', room: 'R', storage: null, locks: new MemoryLocks() }))!;
    expect(s.persistent).toBe(false);
    expect(s.commit({ a: 1 })).toBe(true);
  });

  it('refuses to commit when durable storage starts failing (write-ahead rule)', async () => {
    const o = base();
    const s = (await openSeat(o))!;
    expect(s.commit({ n: 1 })).toBe(true);
    const accepted = s.record;
    o.storage.failWrites = true;
    expect(s.commit({ n: 2 }, { settled: true, data: { rejected: true } })).toBe(false);
    expect(s.persistent).toBe(false);
    expect(s.record).toEqual(accepted);
    o.storage.failWrites = false;
    expect(s.setData({ name: 'player' })).toBe('durable');
    await s.release();
    const reopened = (await openSeat(o))!;
    expect(reopened.journal).toEqual({ n: 1 });
    expect(reopened.settled).toBe(false);
    expect(reopened.data).toEqual({ name: 'player' });
  });

  it.each(['commit', 'save'] as const)('a failed durable %s cannot seed a lockless seat', async (method) => {
    const o = base();
    const s = (await openSeat(o))!;
    o.storage.failWrites = true;
    if (method === 'commit') expect(s.commit({ n: 1 })).toBe(false);
    else {
      expect(s.save({ n: 1 })).toBe('memory');
      expect(s.journal).toEqual({ n: 1 });
    }
    await s.release();
    const unlocked = (await openSeat({ ...o, locks: null }))!;
    expect(unlocked.peerId).not.toBe(s.peerId);
    expect(unlocked.journal).toBeNull();
  });

  it('stops sharing a volatile identity once it becomes durable', async () => {
    const o = base();
    const unlocked = { ...o, locks: null };
    const first = (await openSeat(unlocked))!;
    expect(first.commit({ n: 1 })).toBe(true);
    await first.release();
    const promoted = (await openSeat(o))!;
    expect(promoted.persistent).toBe(true);
    expect(promoted.peerId).toBe(first.peerId);
    expect(promoted.journal).toEqual({ n: 1 });
    await promoted.release();
    const next = (await openSeat(unlocked))!;
    expect(next.peerId).not.toBe(first.peerId);
    expect(next.journal).toBeNull();
  });

  it('removing a lockless seat leaves the durable seat alone', async () => {
    const o = base();
    const s = (await openSeat(o))!;
    await s.release();
    const unlocked = (await openSeat({ ...o, locks: null }))!;
    await unlocked.remove();
    expect((await openSeat(o))!.peerId).toBe(s.peerId);
  });

  it('a quota error on the very first write leaves a volatile seat', async () => {
    const o = base();
    o.storage.quota = 10;
    const s = (await openSeat(o))!;
    expect(s.persistent).toBe(false);
    expect(s.commit({ n: 1 })).toBe(true);
  });

  it('lists and prunes by policy', async () => {
    let t = 1_000_000_000_000;
    const now = () => t;
    const o = { ...base(), now };
    const settled = (await openSeat({ ...o, room: 'SETTLED' }))!;
    settled.save({ done: true }, { settled: true });
    await settled.release();
    const active = (await openSeat({ ...o, room: 'ACTIVE' }))!;
    active.save({ moves: [1] });
    await active.release();
    const empty = (await openSeat({ ...o, room: 'EMPTY' }))!;
    await empty.release();
    const busy = (await openSeat({ ...o, room: 'BUSY' }))!; // still open in "another tab"
    expect(listSeats('game', o.storage).map((s) => s.room).sort()).toEqual(['ACTIVE', 'BUSY', 'EMPTY', 'SETTLED']);
    t += 2 * 3600_000;
    expect((await pruneSeats('game', {}, { storage: o.storage, locks: o.locks, now })).sort()).toEqual(['EMPTY']);
    t += 24 * 3600_000;
    expect(await pruneSeats('game', {}, { storage: o.storage, locks: o.locks, now })).toEqual(['SETTLED']);
    t += 7 * 24 * 3600_000;
    expect(await pruneSeats('game', {}, { storage: o.storage, locks: o.locks, now })).toEqual(['ACTIVE']);
    expect(listSeats('game', o.storage).map((s) => s.room)).toEqual(['BUSY']);
    busy.release();
  });

  it('prunes volatile seats but skips durable seats without an exclusive lock', async () => {
    const o = { ...base(), now: () => 0 };
    const s = (await openSeat(o))!;
    await s.release();
    await (await openSeat({ ...o, room: 'VOLATILE', locks: null }))!.release();
    const opts = { storage: o.storage, now: () => 2 * 3600_000 };
    expect(await pruneSeats(o.app, {}, { ...opts, locks: null })).toEqual(['VOLATILE']);
    expect(await pruneSeats(o.app, {}, { ...opts, locks: denied })).toEqual([]);
    await o.locks.request(s.key, { ifAvailable: true }, async () => {
      expect(await pruneSeats(o.app, {}, { ...opts, locks: o.locks })).toEqual([]);
    });
    expect(listSeats(o.app, o.storage).map((seat) => seat.peerId)).toEqual([s.peerId]);
  });

  it.each([2, 0])('skips a journal changed during prune (updatedAt: 0 → %i)', async (updatedAt) => {
    const o = { ...base(), now: () => 0 };
    const s = (await openSeat(o))!;
    s.commit({ n: 1 });
    await s.release();
    const locks: LockManagerLike = {
      async request(name, options, callback) {
        // Another tab writes between listing and lock acquisition, possibly in the same clock tick.
        const fresh = (await openSeat({ ...o, now: () => updatedAt }))!;
        fresh.commit({ n: 2 });
        await fresh.release();
        return o.locks.request(name, options, callback);
      },
    };
    expect(await pruneSeats(o.app, { idleMs: 1 }, { storage: o.storage, locks, now: () => 2 })).toEqual([]);
    expect(o.locks.isHeld(s.key)).toBe(false);
    expect((await openSeat(o))!.journal).toEqual({ n: 2 });
  });

  it('does not replace a durable seat when a read fails but writes still work', async () => {
    const o = base();
    const seat = (await openSeat(o))!;
    seat.commit({ n: 9 });
    await seat.release();
    o.storage.failReads = true;
    const fallback = (await openSeat(o))!;
    expect(fallback.persistent).toBe(false);
    expect(fallback.peerId).not.toBe(seat.peerId);
    await fallback.release();
    o.storage.failReads = false;
    const restored = (await openSeat(o))!;
    expect(restored.peerId).toBe(seat.peerId);
    expect(restored.journal).toEqual({ n: 9 });
  });

  it('does not claim to prune a seat when deletion fails', async () => {
    const o = base();
    const seat = (await openSeat({ ...o, now: () => 0 }))!;
    await seat.release();
    o.storage.failWrites = true;
    expect(await pruneSeats(o.app, {}, o)).toEqual([]);
    expect(o.locks.isHeld(seat.key)).toBe(false);
    expect(listSeats(o.app, o.storage)).toHaveLength(1);
  });

  it('ignores corrupted records', async () => {
    const o = base();
    o.storage.setItem('hostless:game:seat:ROOMCODE01:player', '{"v":1,"secret":"nope"');
    const s = (await openSeat(o))!;
    expect(s.journal).toBeNull();
    expect(s.persistent).toBe(true);
  });
});
