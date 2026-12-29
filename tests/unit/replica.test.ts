import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { collect, crash, world } from '../helpers.js';
import { Replica, REPLICA_PROTOCOL, type Op, type ReplicaJournal } from '../../src/sessions/replica.js';
import { openSeat } from '../../src/storage/seats.js';
import { MemoryStorage } from '../../src/storage/kv.js';
import { MemoryLocks } from '../../src/storage/locks.js';
import { Identity } from '../../src/identity.js';

type Paint = { cell: number; color: string };

const paint = (state: Record<number, string>, op: Op<Paint>) => ({ ...state, [op.op.cell]: op.op.color });
const EMPTY: Record<number, string> = {};

function signedNumber(id: Identity, n: number, op = n): Op<number> {
  const body = { a: id.peerId, n, l: n, at: 0, op };
  return { ...body, sig: id.signValue({ doc: 'main', ...body }) };
}

function deliver(replica: Replica<number>, ops: Op<number>[]) {
  const data = { v: REPLICA_PROTOCOL, t: 'ops', doc: 'main', ops };
  replica.room.events.emit('message', { channel: 'rp', peer: ops[0].a, reliable: true, data });
}

describe('replica', () => {
  it('converges when everyone acts at once', async () => {
    const w = world();
    const rooms = [await w.join(), await w.join(), await w.join()];
    const reps = rooms.map((room) => new Replica<Paint>({ room, clock: w.clock }));
    await w.run(3000);
    for (let i = 0; i < 30; i++) reps[i % 3].push({ cell: i % 7, color: ['r', 'g', 'b'][i % 3] });
    await w.run(5000);
    const views = reps.map((r) => JSON.stringify(r.fold(paint, EMPTY)));
    expect(new Set(views).size).toBe(1);
    expect(reps.map((r) => r.size)).toEqual([30, 30, 30]);
    expect(new Set(reps.map((r) => JSON.stringify(r.ordered().map((o) => o.sig)))).size).toBe(1);
  });

  it('converges under loss, duplication and reordering (fuzzed schedules)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 1e6 }), fc.array(fc.tuple(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 9 }), fc.integer({ min: 0, max: 400 })), { minLength: 1, maxLength: 40 }), async (seed, schedule) => {
        const w = world({ seed, media: { relay: { latency: 100, jitter: 400, loss: 0.25, duplicate: 0.2 } } });
        const rooms = [await w.join(), await w.join(), await w.join()];
        const reps = rooms.map((room) => new Replica<Paint>({ room, clock: w.clock, syncMs: 2000 }));
        await w.run(4000);
        for (const [who, cell, wait] of schedule) {
          reps[who].push({ cell, color: `c${who}` });
          await w.run(wait);
        }
        await w.run(30_000);
        const views = reps.map((r) => JSON.stringify(r.fold(paint, EMPTY)));
        expect(new Set(views).size).toBe(1);
        expect(reps.map((r) => r.size)).toEqual([schedule.length, schedule.length, schedule.length]);
      }),
      { numRuns: Number(process.env.FUZZ_RUNS ?? 12) },
    );
  });

  it('rejects ops in someone else\'s name', async () => {
    const w = world();
    const a = await w.join();
    const b = await w.join();
    const ra = new Replica<Paint>({ room: a, clock: w.clock });
    new Replica<Paint>({ room: b, clock: w.clock });
    await w.run(2000);
    const mallory = Identity.generate();
    const forged = (signer: Identity): Op<Paint> => {
      const body = { doc: 'main', a: b.peerId, n: 1, l: 1, at: 0, op: { cell: 1, color: 'x' } };
      return { a: b.peerId, n: 1, l: 1, at: 0, op: body.op, sig: signer.signValue(body) };
    };
    b.send(a.peerId, { v: REPLICA_PROTOCOL, t: 'ops', doc: 'main', ops: [forged(mallory)] }, { channel: 'rp' });
    await w.run(500);
    expect(ra.size).toBe(0);
    // a genuine op from b is fine
    b.send(a.peerId, { v: REPLICA_PROTOCOL, t: 'ops', doc: 'main', ops: [forged(b.identity)] }, { channel: 'rp' });
    await w.run(500);
    expect(ra.size).toBe(1);
  });

  it('a late joiner receives the whole log', async () => {
    const w = world();
    const a = new Replica<Paint>({ room: await w.join(), clock: w.clock });
    for (let i = 0; i < 400; i++) a.push({ cell: i, color: 'r' });
    const late = new Replica<Paint>({ room: await w.join(), clock: w.clock });
    await w.run(10_000);
    expect(late.size).toBe(400);
  });

  it('splits live and recovery batches by byte size and rejects oversized single ops', async () => {
    const w = world();
    const link = { maxMessageBytes: 1024 };
    const join = async () => new Replica<string>({ room: await w.join({ link }), clock: w.clock });
    const sender = await join();
    const live = await join();
    await w.run(2000);
    expect(sender.push('é'.repeat(250))?.n).toBe(1);
    expect(sender.push('Ж'.repeat(250))?.n).toBe(2);
    await w.run(500);
    expect(live.ops()).toEqual(sender.ops());
    const late = await join();
    await w.run(5000);
    expect(late.ops()).toEqual(sender.ops());
    expect(sender.push('é'.repeat(600))).toBeNull();
    expect(sender.push('small')?.n).toBe(3);
  });

  it('replays a smaller batch per peer when only one segment can be queued', async () => {
    const w = world();
    const join = async (maxQueued: number) => new Replica<number>({
      room: await w.join({ link: { maxMessageBytes: 800, segmentBytes: 400, maxQueued } }), clock: w.clock, syncMs: 500,
    });
    const replicas = [await join(1), await join(1), await join(64)];
    const common = Array.from({ length: 15 }, () => signedNumber(Identity.generate(), 1));
    for (const r of replicas) deliver(r, [signedNumber(Identity.generate(), 1), ...common]);
    await w.run(11_000);
    expect(replicas.map((r) => r.size)).toEqual([18, 18, 18]);
  });

  it('does not expose the signed operation through validators or the seat journal', async () => {
    const w = world();
    const seat = (await openSeat<ReplicaJournal<Paint>>({ app: 'paint', room: 'doc', storage: new MemoryStorage(), locks: new MemoryLocks() }))!;
    const retained: Paint[] = [];
    const replica = new Replica<Paint>({ room: await w.join({ identity: seat.identity }), seat, clock: w.clock,
      validate: (v) => { retained.push(v as Paint); return true; } });
    const first = replica.push({ cell: 1, color: 'blue' })!;
    retained[0].cell = 100;
    seat.journal!.ops[0].op.color = 'red';
    expect(replica.ops()).toEqual([first]);
    replica.destroy();
    await seat.release();
  });

  it('recovers when neither vector fits without requesting a whole log per fragment', async () => {
    const w = world();
    const join = async () => new Replica<number>({ room: await w.join({ link: { maxMessageBytes: 512 } }), clock: w.clock, syncMs: 500 });
    const a = await join();
    const b = await join();
    const common = Array.from({ length: 10 }, () => signedNumber(Identity.generate(), 1));
    deliver(a, [...common, signedNumber(Identity.generate(), 1)]);
    deliver(b, [signedNumber(Identity.generate(), 1), ...common]);
    const traffic = [a, b].map((r) => {
      expect(r.room.fits({ v: REPLICA_PROTOCOL, t: 'vec', doc: 'main', vec: r.vector() }, 'rp')).toBe(false);
      return collect<{ t: string }>(r.room, 'rp');
    });
    await w.run(7500);
    expect([a.size, b.size]).toEqual([12, 12]);
    expect(a.ordered()).toEqual(b.ordered());
    // One small replay per interval and the initial join, not a burst of full-log responses.
    for (const messages of traffic) expect(messages.length).toBeLessThanOrEqual(16);
  });

  it('can ask a peer with a fitting vector for a missing suffix when its own vector is too large', async () => {
    const w = world();
    const link = { maxMessageBytes: 512 };
    const a = new Replica<number>({ room: await w.join({ link }), clock: w.clock });
    const b = new Replica<number>({ room: await w.join({ link }), clock: w.clock });
    const author = Identity.generate();
    const first = signedNumber(author, 1);
    deliver(a, [first, ...Array.from({ length: 10 }, () => signedNumber(Identity.generate(), 1))]);
    deliver(b, [first, signedNumber(author, 2)]);
    const received = collect<{ ops?: Op<number>[] }>(a.room, 'rp');
    await w.run(2000);
    expect(a.vector()[author.peerId]).toBe(2);
    expect(a.ordered()).toEqual(b.ordered());
    expect(received.flatMap((m) => m.ops ?? []).map((op) => op.n)).toEqual([2]);
  });

  it('cannot overwrite a replacement replica’s journal after destroy', async () => {
    const w = world();
    const seat = (await openSeat<ReplicaJournal<number>>({ app: 'test-game', room: 'ABCDEFGHJK', storage: new MemoryStorage(), locks: new MemoryLocks() }))!;
    const room = await w.join({ identity: seat.identity });
    const old = new Replica<number>({ room, seat, clock: w.clock });
    old.push(1);
    old.destroy();
    const current = new Replica<number>({ room, seat, clock: w.clock });
    expect(current.push(2)?.n).toBe(2);
    expect(old.push(3)).toBeNull();
    expect(seat.journal!.ops).toEqual(current.ops());
  });

  it('does not enqueue a stale save after a remote op listener replaces the replica', async () => {
    const w = world();
    const seat = (await openSeat<ReplicaJournal<number>>({ app: 'test-game', room: 'ABCDEFGHJK', storage: new MemoryStorage(), locks: new MemoryLocks() }))!;
    const opts = { room: await w.join({ identity: seat.identity }), seat, clock: w.clock };
    const old = new Replica<number>(opts);
    const other = new Replica<number>({ room: await w.join(), clock: w.clock });
    await w.run(2000);
    old.on('op', () => {
      old.destroy();
      new Replica<number>(opts).push(2);
    });
    other.push(1);
    await w.run(1000);
    expect(seat.journal!.ops.map((o) => o.op)).toEqual([2, 1]);
  });

  it('flushes the committed op when destroyed inside its op listener', async () => {
    const w = world();
    const a = new Replica<number>({ room: await w.join(), clock: w.clock, batchMs: 5000 });
    const b = new Replica<number>({ room: await w.join(), clock: w.clock });
    await w.run(2000);
    a.on('op', () => a.destroy());
    a.push(1);
    await w.run(500);
    expect(b.ops()).toEqual(a.ops());
  });

  it('keeps its sequence across a reload (no reused numbers)', async () => {
    const w = world();
    const storage = new MemoryStorage();
    const locks = new MemoryLocks();
    const other = new Replica<Paint>({ room: await w.join(), clock: w.clock });
    let seat = (await openSeat<ReplicaJournal<Paint>>({ app: 'test-game', room: 'ABCDEFGHJK', storage, locks }))!;
    let room = await w.join({ identity: seat.identity });
    let me = new Replica<Paint>({ room, seat, clock: w.clock });
    await w.run(2000);
    me.push({ cell: 1, color: 'a' });
    me.push({ cell: 2, color: 'b' });
    // the tab dies right after the ops were committed, before they were flushed
    crash(room);
    me.destroy();
    await seat.release();
    seat = (await openSeat<ReplicaJournal<Paint>>({ app: 'test-game', room: 'ABCDEFGHJK', storage, locks }))!;
    room = await w.join({ identity: seat.identity });
    me = new Replica<Paint>({ room, seat, clock: w.clock });
    expect(me.size).toBe(2);
    const third = me.push({ cell: 3, color: 'c' })!;
    expect(third.n).toBe(3);
    await w.run(6000);
    expect(other.size).toBe(3);
    expect(JSON.stringify(other.fold(paint, EMPTY))).toBe(JSON.stringify(me.fold(paint, EMPTY)));
  });

  it('replays a journal longer than the network gap window without reusing a sequence', async () => {
    const w = world();
    const opts = { app: 'test-game', room: 'ABCDEFGHJK', storage: new MemoryStorage(), locks: new MemoryLocks() };
    const seat = (await openSeat<ReplicaJournal<number>>(opts))!;
    const room = await w.join({ identity: seat.identity });
    const me = new Replica<number>({ room, seat, clock: w.clock });
    for (let i = 1; i <= 1002; i++) me.push(i);
    crash(room);
    me.destroy();
    await seat.release();
    const reopened = (await openSeat<ReplicaJournal<number>>(opts))!;
    const restored = new Replica<number>({ room: await w.join({ identity: reopened.identity }), seat: reopened, clock: w.clock });
    expect(restored.size).toBe(1002);
    expect(restored.push(1003)).toMatchObject({ n: 1003, l: 1003 });
  });

  it('does not replace a journal for a different document or a damaged op list', async () => {
    const w = world();
    const seat = (await openSeat<ReplicaJournal<number>>({ app: 'test-game', room: 'ABCDEFGHJK', storage: new MemoryStorage(), locks: new MemoryLocks() }))!;
    const room = await w.join({ identity: seat.identity });
    const opts = { room, seat, clock: w.clock };
    const original = new Replica<number>(opts);
    original.push(1);
    original.destroy();
    const journal = seat.journal!;
    for (const damaged of [{ ...journal, doc: 'other' }, { ...journal, ops: null }, { ...journal, ops: [null] }]) {
      seat.save(damaged as ReplicaJournal<number>);
      const restored = new Replica<number>(opts);
      let errors = 0;
      restored.on('storage-error', () => errors++);
      expect(restored.push(2)).toBeNull();
      expect(errors).toBe(1);
      restored.destroy();
      expect(seat.journal).toEqual(damaged);
    }
  });

  it('never overwrites own ops rejected during journal replay', async () => {
    const w = world();
    const seat = (await openSeat<ReplicaJournal<number>>({ app: 'test-game', room: 'ABCDEFGHJK', storage: new MemoryStorage(), locks: new MemoryLocks() }))!;
    const room = await w.join({ identity: seat.identity });
    const original = new Replica<number>({ room, seat, clock: w.clock });
    original.push(1);
    original.push(-1);
    original.destroy();
    const restored = new Replica<number>({ room, seat, clock: w.clock, validate: (op) => Number(op) > 0 });
    let errors = 0;
    restored.on('storage-error', () => errors++);
    expect(restored.size).toBe(1);
    expect(restored.push(3)).toBeNull();
    expect(errors).toBe(1);
    const other = new Replica<number>({ room: await w.join(), clock: w.clock });
    other.push(4);
    await w.run(3000);
    expect(restored.size).toBe(2);
    expect(seat.journal?.ops.map((o) => o.op)).toEqual([1, -1]);
  });

  it('validates and snapshots local ops before committing or broadcasting them, and stops at capacity', async () => {
    const w = world();
    const seat = (await openSeat<ReplicaJournal<Paint>>({ app: 'test-game', room: 'ABCDEFGHJK', storage: new MemoryStorage(), locks: new MemoryLocks() }))!;
    const room = await w.join({ identity: seat.identity });
    const validate = (op: unknown, author: string) => author === room.peerId && (op as Paint).cell >= 0;
    const me = new Replica<Paint>({ room, seat, clock: w.clock, validate, maxOps: 1 });
    const other = new Replica<Paint>({ room: await w.join(), clock: w.clock, validate });
    await w.run(2000);
    expect(me.push({ cell: -1, color: 'x' })).toBeNull();
    expect(seat.journal).toBeNull();
    const input = { cell: 0, color: 'red' };
    expect(me.push(input)?.n).toBe(1);
    input.color = 'blue';
    expect(me.push(input)).toBeNull();
    await w.run(1000);
    expect(me.ops().map((o) => o.op.color)).toEqual(['red']);
    expect(seat.journal?.ops).toEqual(me.ops());
    expect(other.ops()).toEqual(me.ops());
  });

  it('keeps signed ops private across push, reads, both fold paths and local and remote listeners', async () => {
    const w = world();
    const a = new Replica<Paint>({ room: await w.join(), clock: w.clock });
    const b = new Replica<Paint>({ room: await w.join(), clock: w.clock });
    await w.run(2000);
    const mutate = (x: Op<Paint>) => {
      x.n = 99;
      x.op.color = 'changed';
    };
    a.on('op', mutate);
    b.on('op', mutate);
    b.room.channel<{ ops?: Op<Paint>[] }>('rp').on(({ data }) => data.ops?.forEach(mutate));
    const reducer = (n: number, x: Op<Paint>) => {
      mutate(x);
      return n + 1;
    };
    for (const cell of [1, 2]) {
      const pushed = a.push({ cell, color: 'red' })!;
      expect(pushed).toMatchObject({ n: cell, op: { color: 'red' } });
      mutate(pushed);
      mutate(a.ordered()[0]);
      mutate(a.ops()[0]);
      expect(a.fold(reducer, 0)).toBe(cell);
      expect(a.ops()[cell - 1]).toMatchObject({ n: cell, op: { color: 'red' } });
    }
    await w.run(500);
    expect(b.ops()).toEqual(a.ops());
  });

  it('uses a wire-safe timestamp even when a clock reports fractional milliseconds', async () => {
    const w = world();
    const a = new Replica<number>({ room: await w.join(), clock: w.clock });
    const b = new Replica<number>({ room: await w.join(), clock: w.clock });
    await w.run(2000.5);
    expect(a.push(1)).not.toBeNull();
    await w.run(1000);
    expect(b.ops()).toEqual(a.ops());
  });

  it('refuses to stamp a local op beyond the accepted Lamport limit', async () => {
    const w = world();
    const a = new Replica<number>({ room: await w.join(), clock: w.clock, maxOps: 2 });
    const b = await w.join();
    await w.run(2000);
    const body = { doc: 'main', a: b.peerId, n: 1, l: 2, at: 0, op: 1 };
    const signed = { ...body, sig: b.identity.signValue(body) };
    b.send(a.room.peerId, { v: REPLICA_PROTOCOL, t: 'ops', doc: 'main', ops: [signed] }, { channel: 'rp' });
    await w.run(500);
    expect(a.size).toBe(1);
    expect(a.push(2)).toBeNull();
    expect(a.vector()).toEqual({ [b.peerId]: 1 });
  });

  it('refuses an op it cannot store', async () => {
    const w = world();
    const storage = new MemoryStorage();
    const seat = (await openSeat<ReplicaJournal<Paint>>({ app: 'test-game', room: 'ABCDEFGHJK', storage, locks: new MemoryLocks() }))!;
    const me = new Replica<Paint>({ room: await w.join({ identity: seat.identity }), seat, clock: w.clock });
    storage.failWrites = true;
    expect(me.push({ cell: 1, color: 'a' })).toBeNull();
    expect(me.size).toBe(0);
  });

  it('fold equals a fresh reduction even when ops arrive out of order', async () => {
    const w = world({ media: { relay: { latency: 50, jitter: 2000 } } });
    const rooms = [await w.join(), await w.join()];
    const reps = rooms.map((room) => new Replica<Paint>({ room, clock: w.clock }));
    await w.run(3000);
    let calls = 0;
    const counting = (s: Record<number, string>, op: Op<Paint>) => (calls++, paint(s, op));
    for (let i = 0; i < 40; i++) {
      reps[i % 2].push({ cell: i % 5, color: `x${i}` });
      reps[0].fold(counting, EMPTY);
      await w.run(30);
    }
    await w.run(10_000);
    const cached = JSON.stringify(reps[0].fold(counting, EMPTY));
    const fresh = JSON.stringify(reps[0].ordered().reduce(paint, EMPTY));
    expect(cached).toBe(fresh);
  });

  it('keeps the valid prefix before an authentic invalid op, even across a gap', async () => {
    const w = world();
    const b = new Replica<number>({ room: await w.join(), clock: w.clock });
    const ops = [1, 2, 3, -4, 5].map((n) => b.push(n)!);
    b.destroy(); // manually deliver the signed ops; no automatic replies to gap requests
    const a = new Replica<number>({ room: await w.join(), clock: w.clock, validate: (op) => Number(op) > 0 });
    await w.run(2000);
    const invalid: number[] = [];
    a.on('invalid', (i) => invalid.push(i.n));
    const send = (...indices: number[]) => b.room.send(a.room.peerId, { v: REPLICA_PROTOCOL, t: 'ops', doc: 'main', ops: indices.map((i) => ops[i]) }, { channel: 'rp' });
    send(0, 2, 4, 3);
    await w.run(500);
    expect(a.ops().map((o) => o.op)).toEqual([1]);
    expect(a.hasGaps).toBe(true);
    send(1, 3, 4);
    await w.run(3000);
    expect(a.ops().map((o) => o.op)).toEqual([1, 2, 3]);
    expect(a.hasGaps).toBe(false);
    expect(invalid).toEqual([4]);
  });

  it('expires only inactive invalid authors, retaining blocks for accepted, pending and own ops', async () => {
    const w = world();
    const a = new Replica<number>({ room: await w.join(), clock: w.clock, validate: (op) => Number(op) > 0, maxOps: 4 });
    const active = Identity.generate();
    const pending = Identity.generate();
    const invalid: string[] = [];
    a.on('invalid', ({ author }) => invalid.push(author));
    deliver(a, [signedNumber(active, 2, -1), signedNumber(active, 1), signedNumber(pending, 2), signedNumber(pending, 3, -1), signedNumber(a.room.identity, 1, -1)]);
    const churn = Array.from({ length: 257 }, () => signedNumber(Identity.generate(), 1, -1));
    deliver(a, churn);
    expect(invalid).toHaveLength(260);
    invalid.length = 0;
    deliver(a, [churn[0], churn[256], signedNumber(active, 2), signedNumber(pending, 1), signedNumber(pending, 3)]);
    expect(invalid).toEqual([churn[0].a]);
    expect(a.vector()).toEqual({ [active.peerId]: 1, [pending.peerId]: 2 });
    expect(a.push(1)).toBeNull();
  });

  it('does not request the same gap on every duplicate and still fills it at capacity', async () => {
    const w = world();
    const a = new Replica<number>({ room: await w.join(), clock: w.clock, maxOps: 2 });
    const b = await w.join();
    await w.run(2000);
    const messages = collect<{ t: string }>(b, 'rp');
    const send = (...ops: Op<number>[]) => b.send(a.room.peerId, { v: REPLICA_PROTOCOL, t: 'ops', doc: 'main', ops }, { channel: 'rp' });
    const tail = signedNumber(b.identity, 2);
    for (let i = 0; i < 5; i++) send(tail);
    await w.run(500);
    expect(a.hasGaps).toBe(true);
    expect(messages.filter((m) => m.t === 'vec')).toHaveLength(1);
    send(signedNumber(Identity.generate(), 2));
    await w.run(500);
    expect(a.push(3)).toBeNull();
    send(signedNumber(b.identity, 1));
    await w.run(500);
    expect(a.ops().map((o) => o.op)).toEqual([1, 2]);
    expect(a.hasGaps).toBe(false);
    expect(a.push(3)).toBeNull();
  });

  it('validates ops with the app hook', async () => {
    const w = world();
    const validate = (op: unknown) => typeof (op as Paint)?.cell === 'number' && (op as Paint).cell < 100;
    const a = new Replica<Paint>({ room: await w.join(), clock: w.clock, validate });
    const b = new Replica<Paint>({ room: await w.join(), clock: w.clock });
    const invalid: number[] = [];
    a.on('invalid', (i) => invalid.push(i.n));
    await w.run(2000);
    b.push({ cell: 1000, color: 'r' });
    b.push({ cell: 5, color: 'r' });
    await w.run(6000);
    // the invalid first op blocks the author's later ops (causal order), as it should
    expect(a.size).toBe(0);
    expect(a.hasGaps).toBe(false);
    expect(invalid).toEqual([1]);
  });
});
