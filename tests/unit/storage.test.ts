import { describe, expect, it, vi } from 'vitest';
import { defaultStorage, MemoryStorage, SafeStore } from '../../src/storage/kv.js';
import { MemoryLocks, type LockManagerLike } from '../../src/storage/locks.js';
import { listSeats, openSeat, pruneSeats } from '../../src/storage/seats.js';

const base = () => ({ app: 'game', room: 'ROOMCODE01', storage: new MemoryStorage(), locks: new MemoryLocks() });

describe('storage failure boundaries', () => {
  it('resolving default storage does not overwrite app data', () => {
    const storage = new MemoryStorage();
    storage.setItem('__hostless_probe__', 'mine');
    vi.stubGlobal('localStorage', storage);
    try {
      expect(defaultStorage()).toBe(storage);
      expect(storage.getItem('__hostless_probe__')).toBe('mine');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reloads a durable seat from full default storage but refuses new writes', async () => {
    const { storage, ...o } = base();
    vi.stubGlobal('localStorage', storage);
    try {
      const first = (await openSeat(o))!;
      expect(first.commit({ n: 1 })).toBe(true);
      await first.release();
      storage.quota = storage.getItem(first.key)!.length;
      expect(listSeats(o.app).map((s) => s.peerId)).toEqual([first.peerId]);
      const restored = (await openSeat(o))!;
      expect(restored.peerId).toBe(first.peerId);
      expect(restored.journal).toEqual({ n: 1 });
      expect(restored.commit({ n: 100 })).toBe(false);
      await restored.release();
      const fresh = (await openSeat({ ...o, room: 'NEW' }))!;
      expect(fresh.persistent).toBe(false);
      await fresh.release();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not replace a JSON value when stringify returns no text', () => {
    // Like Web Storage, coerce setItem's arguments to strings.
    class BrowserStorage extends MemoryStorage {
      override setItem(key: string, value: string) { super.setItem(key, String(value)); }
    }
    const store = new SafeStore(new BrowserStorage());
    expect(store.setJson('key', 1)).toBe(true);
    expect(store.setJson('key', undefined)).toBe(false);
    expect(store.getJson('key')).toBe(1);
  });
});

describe('seat ownership', () => {
  it('reports failed removal, releases the lock, and allows a retry after reopening', async () => {
    const o = base();
    const seat = (await openSeat(o))!;
    o.storage.failWrites = true;
    expect(await seat.tryRemove()).toBe(false);
    expect(o.locks.isHeld(seat.key)).toBe(false);
    const retry = (await openSeat(o))!;
    expect(retry.peerId).toBe(seat.peerId);
    o.storage.failWrites = false;
    expect(await seat.tryRemove()).toBe(false);
    expect(await retry.tryRemove()).toBe(true);
    expect(o.locks.isHeld(seat.key)).toBe(false);
    expect(o.storage.length).toBe(0);
  });

  it('reports successful volatile removal without deleting a durable sibling', async () => {
    const o = base();
    const durable = (await openSeat(o))!;
    await durable.release();
    const unlocked = { ...o, locks: null };
    const fallback = (await openSeat(unlocked))!;
    expect(await fallback.tryRemove()).toBe(true);
    const fresh = (await openSeat(unlocked))!;
    expect(fresh.peerId).not.toBe(fallback.peerId);
    await fresh.release();
    expect((await openSeat(o))!.peerId).toBe(durable.peerId);
  });

  it('adopts an untagged legacy journal on write, not just on open', async () => {
    const storage = new MemoryStorage(), locks = new MemoryLocks();
    const id = { app: 'legacy', room: 'room', storage, locks };
    const old = (await openSeat(id))!;
    expect(old.commit({ turn: 8 })).toBe(true);
    await old.release();
    const raw = storage.getItem(old.key);
    const session = (await openSeat({ ...id, protocol: 3 }))!;
    expect(session.journal).toEqual({ turn: 8 });
    expect(storage.getItem(old.key)).toEqual(raw);
    expect(session.commit({ turn: 9 })).toBe(true);
    await session.release();
    await expect(openSeat({ ...id, protocol: 4 })).rejects.toMatchObject({ code: 'protocol-mismatch' });
    const latest = (await openSeat({ ...id, protocol: 3 }))!;
    expect(latest.journal).toEqual({ turn: 9 });
    await latest.release();
  });

  it('keeps journals reloadable with a sub-millisecond clock', async () => {
    const o = { ...base(), now: () => 123.5 };
    const seat = (await openSeat(o))!;
    expect(seat.commit({ n: 1 })).toBe(true);
    await seat.release();
    const restored = (await openSeat(o))!;
    expect(restored.journal).toEqual({ n: 1 });
    expect(restored.peerId).toBe(seat.peerId);
    await restored.release();
  });

  it('releases the lock if seat initialization throws', async () => {
    const o = base();
    await expect(openSeat({ ...o, now: () => { throw new Error('clock'); } })).rejects.toThrow('clock');
    const retry = await openSeat(o);
    expect(retry).not.toBeNull();
    await retry!.release();
  });

  it('every release waits for the same asynchronous unlock', async () => {
    const o = base();
    let finish!: () => void;
    const delay = new Promise<void>((resolve) => { finish = resolve; });
    const locks: LockManagerLike = {
      request: (name, options, callback) => o.locks.request(name, options, async (lock) => {
        await callback(lock);
        await delay;
      }),
    };
    const seat = (await openSeat({ ...o, locks }))!;
    const first = seat.release();
    const second = seat.release().then(() => o.locks.isHeld(seat.key));
    await Promise.resolve();
    finish();
    await first;
    expect(await second).toBe(false);
  });

  it('uses the requested room even if options are reused while waiting for the lock', async () => {
    const o = base();
    const original = { ...o };
    const seat = (await openSeat(o))!;
    seat.commit({ n: 1 });
    await seat.release();
    const pending = openSeat(o);
    o.room = 'SECOND';
    const restored = (await pending)!;
    expect(restored.peerId).toBe(seat.peerId);
    await restored.release();
    expect((await openSeat(original))!.journal).toEqual({ n: 1 });
  });

  it('keeps distinct tuples separate even if their storage keys collide', async () => {
    const o = base();
    const a = { ...o, room: 'one:two', role: 'three' };
    const b = { ...o, room: 'one', role: 'two:three' };
    const first = (await openSeat(a))!;
    first.commit({ n: 1 });
    await first.release();
    const second = (await openSeat(b))!;
    expect(second.persistent).toBe(false);
    expect(second.peerId).not.toBe(first.peerId);
    second.commit({ n: 2 });
    await second.release();
    expect(listSeats(o.app, o.storage).map((s) => s.room).sort()).toEqual(['one', 'one:two']);
    const restored = (await openSeat(a))!;
    expect(restored.journal).toEqual({ n: 1 });
    await restored.release();
    const other = (await openSeat(b))!;
    expect(other.journal).toEqual({ n: 2 });
    await other.remove();
    expect((await openSeat(a))!.peerId).toBe(first.peerId);
  });

  it('does not list or prune records stored under unrelated keys', async () => {
    const o = base();
    const seat = (await openSeat({ ...o, now: () => 0 }))!;
    const backup = seat.key + ':backup';
    o.storage.setItem(backup, o.storage.getItem(seat.key)!);
    await seat.remove();
    expect(listSeats(o.app, o.storage)).toEqual([]);
    expect(await pruneSeats(o.app, {}, o)).toEqual([]);
    expect(o.storage.getItem(backup)).not.toBeNull();
  });
});
