import { describe, expect, it } from 'vitest';
import { APP, CODE, world } from '../helpers.js';
import { raceTo } from '../engines.js';
import { TurnMatch, TURN_PROTOCOL, type TurnJournal } from '../../src/sessions/turn-match.js';
import { openSeat } from '../../src/storage/seats.js';
import { MemoryStorage } from '../../src/storage/kv.js';
import { MemoryLocks } from '../../src/storage/locks.js';
import { Mailbox } from '../../src/mailbox.js';
import { FakeNostrNetwork } from '../../src/testing/fake-nostr-relay.js';

async function pair(goal = 3) {
  const w = world({ media: { direct: { direct: true, latency: 15 } } });
  const engine = raceTo(goal, 2);
  const seat = (await openSeat<TurnJournal>({ app: APP.id, room: CODE, role: 'host', storage: new MemoryStorage(), locks: new MemoryLocks() }))!;
  const room = await w.join({ identity: seat.identity });
  const other = await w.join();
  const restore = () => new TurnMatch({ room, role: 'host', engine, seat, clock: w.clock });
  const a = restore();
  const b = new TurnMatch({ room: other, role: 'guest', engine, clock: w.clock });
  a.ready({ ok: true }); b.ready({ ok: true });
  await w.run(2000);
  expect(a.phase).toBe('playing');
  return { w, a, b, seat, restore };
}

describe('TurnMatch recovery', () => {
  it('keeps a confirmed empty game on both sides of a host reload despite stale lobby messages', async () => {
    const { w, a, b, restore } = await pair();
    const id = a.matchId;
    a.destroy();
    const host = restore();
    b.room.channel('tm').send(host.room.peerId, { v: TURN_PROTOCOL, t: 'ready', rev: 0, lineup: null });
    await w.run(500);
    expect([host.matchId, b.matchId]).toEqual([id, id]);
    host.room.channel('tm').send(b.room.peerId, { v: TURN_PROTOCOL, t: 'reset', id });
    await w.run(500);
    expect(b.matchId).toBe(id);
    expect(host.move(1)).toBe(true);
    await w.run(500);
    expect(b.history).toEqual(host.history);
  });

  it('keeps signed moves intact when UI listeners annotate their copies', async () => {
    const w = world();
    const engine = { setup: () => 0, turn: () => 0, apply: (s: number, _seat: number, m: { n: number }) => s + m.n, result: () => null };
    const a = new TurnMatch({ room: await w.join(), engine, role: 'host', clock: w.clock });
    const b = new TurnMatch({ room: await w.join(), engine, role: 'guest', clock: w.clock });
    a.ready({}); b.ready({});
    await w.run(2000);
    a.on('move', ({ move }) => { (move as { n: number }).n = 2; });
    expect(a.move({ n: 1 })).toBe(true);
    const displayed = a.history;
    displayed[0].sig = 'changed';
    await w.run(300);
    expect(a.history[0].m).toEqual({ n: 1 });
    expect(a.history).toEqual(b.history);
  });

  it('does not stop a confirmed match on an unscoped quit', async () => {
    const { w, a, b } = await pair();
    const stop = (id: string | null) => b.room.channel('tm').send(a.room.peerId, { v: TURN_PROTOCOL, t: 'stop', id, reason: 'quit' });
    stop(null);
    await w.run(500);
    expect(a.stopReason).toBeNull();
    stop(a.matchId);
    await w.run(500);
    expect(a.stopReason).toBe('quit');
  });

  it('does not award an unconfirmed proposal on reload even when setup is terminal', async () => {
    const w = world();
    const seat = (await openSeat<TurnJournal>({ app: APP.id, room: CODE, role: 'host', storage: new MemoryStorage(), locks: new MemoryLocks() }))!;
    const room = await w.join({ identity: seat.identity });
    const guest = await w.join();
    const engine = { setup: () => 0, turn: () => null, result: () => ({ winner: 0 }), apply: () => null };
    const open = () => new TurnMatch({ room, engine, seat, role: 'host', clock: w.clock });
    const host = open();
    await w.run(1000);
    host.ready({});
    guest.channel('tm').send(room.peerId, { v: TURN_PROTOCOL, t: 'ready', rev: 1, lineup: {} });
    await w.run(500);
    expect(host.matchId).not.toBeNull();
    expect(seat.journal?.confirmed).toBe(false);
    host.destroy();
    const restored = open();
    const results: unknown[] = [];
    restored.on('result', r => results.push(r));
    await w.run(500);
    expect(results).toEqual([]);
    expect(restored.phase).toBe('lobby');
    guest.channel('tm').send(room.peerId, { v: TURN_PROTOCOL, t: 'head', id: host.matchId, len: 0, last: '' });
    await w.run(500);
    expect(results).toHaveLength(1);
  });

  it('accepts a matching state as confirmation without waiting for another heartbeat', async () => {
    const { w, a, b, seat, restore } = await pair();
    a.destroy(); b.destroy();
    seat.save({ ...seat.journal!, confirmed: false });
    const pending = restore();
    const { history, ...header } = seat.journal!.match!;
    await w.run(100);
    expect(pending.phase).toBe('lobby');
    b.room.channel('tm').send(a.room.peerId, { v: TURN_PROTOCOL, t: 'state', ...header, base: 0, moves: history, len: 0 });
    await w.run(500);
    expect(pending.phase).toBe('playing');
    expect(seat.journal?.confirmed).toBe(true);
  });

  it('does not overwrite a signed history when its journal envelope is incompatible', async () => {
    const { a, seat, restore } = await pair();
    expect(a.move(1)).toBe(true);
    a.destroy();
    const journal = seat.journal!;
    seat.save({ ...journal, role: 'guest' });
    expect(restore).toThrow(/journal/);
    expect(seat.journal?.match?.history).toHaveLength(1);
  });

  it('replays a mailbox final atomically before a move listener can choose an old turn again', async () => {
    const { w, a, b, seat, restore } = await pair();
    const empty = structuredClone(seat.journal!);
    expect(a.move(1)).toBe(true);
    await w.run(300);
    expect(b.move(1)).toBe(true);
    await w.run(300);
    expect(a.move(1)).toBe(true);
    const { history, ...header } = seat.journal!.match!;
    a.destroy();
    seat.save(empty);
    const recovered = restore();
    const attempts: boolean[] = [];
    const seen: number[] = [];
    recovered.on('move', ({ index }) => {
      seen.push(index);
      if (index === 1) attempts.push(recovered.move(2));
    });
    const archive = { v: TURN_PROTOCOL, t: 'state', ...header, base: 0, moves: history, len: history.length };
    expect(recovered.receiveArchive(b.room.peerId, archive)).toBe(true);
    expect(attempts).toEqual([false]);
    expect(seen).toEqual([0, 1, 2]);
    expect(recovered.history).toEqual(history);
    expect(seat.journal?.match?.history).toEqual(history);
  });

  it('drains a final received during a move listener before emitting the result', async () => {
    const { w, a, b, seat, restore } = await pair(2);
    expect(a.move(1)).toBe(true);
    await w.run(300);
    expect(b.move(1)).toBe(true);
    await w.run(300);
    const { history, ...header } = seat.journal!.match!;
    a.destroy(); b.destroy();
    seat.save({ ...seat.journal!, match: { ...header, history: [] } });
    const recovered = restore();
    const seen: string[] = [];
    const msg = { v: TURN_PROTOCOL, t: 'state', ...header, base: 0 };
    recovered.on('move', ({ index }) => {
      if (index === 0) recovered.receiveArchive(b.room.peerId, { ...msg, moves: history, len: 2 });
    });
    recovered.on('move', ({ index }) => seen.push(`move ${index}`));
    recovered.on('result', () => seen.push('result'));
    b.room.channel('tm').send(a.room.peerId, { ...msg, moves: history.slice(0, 1), len: 1 });
    await w.run(500);
    expect(seen).toEqual(['move 0', 'move 1', 'result']);
  });

  it('persists a received batch before a move listener can quit and stops delivering it on leave', async () => {
    const { w, a, b, seat, restore } = await pair(10);
    const empty = structuredClone(seat.journal!);
    expect(a.move(1)).toBe(true);
    await w.run(300);
    expect(b.move(1)).toBe(true);
    await w.run(300);
    a.destroy();
    seat.save(empty);
    const recovered = restore();
    const seen: number[] = [];
    recovered.on('move', ({ index }) => { seen.push(index); recovered.leave({ quit: true }); });
    await w.run(500);
    expect(seen).toEqual([0]);
    expect(recovered.stopReason).toBe('quit');
    expect(seat.journal?.match?.history).toEqual(b.history);
    expect(seat.journal?.stopped).toBe('quit');
  });

  it('does not keep replaying moves or emit a result after a start listener closes the session', async () => {
    const { a, b, seat, restore } = await pair();
    const proposal = { ...structuredClone(seat.journal!), confirmed: false };
    expect(a.move(3)).toBe(true);
    const { history, ...header } = seat.journal!.match!;
    a.destroy();
    seat.save(proposal);
    const recovered = restore();
    const seen: string[] = [];
    recovered.on('start', () => { seen.push('start'); recovered.leave(); });
    recovered.on('move', () => seen.push('move'));
    recovered.on('result', () => seen.push('result'));
    recovered.on('change', () => seen.push('change'));
    recovered.receiveArchive(b.room.peerId, { v: TURN_PROTOCOL, t: 'state', ...header, base: 0, moves: history, len: 1 });
    expect(seen).toEqual(['start']);
    expect(seat.journal?.match?.history).toEqual(history);
  });

  it('ignores a malformed relay timestamp rather than losing a valid copy from another relay', async () => {
    const w = world();
    const a = await w.join();
    const b = await w.join();
    const net = new FakeNostrNetwork(w.clock);
    const good = net.add('wss://good.test');
    const bad = net.add('wss://bad.test');
    const opts = { secrets: a.secrets, now: () => w.clock.now(), relays: net.urls, ws: net.ws };
    const event = new Mailbox({ ...opts, identity: a.identity }).seal('final', 42, [b.peerId]);
    good.stored.push(event);
    bad.stored.push({ ...event, created_at: { toString: null } as unknown as number });
    const copy = new Mailbox({ ...opts, identity: b.identity }).get(a.peerId, 'final');
    const check = expect(copy).resolves.toBe(42);
    await w.run(100);
    await check;
  });
});
