import { describe, expect, it, vi } from 'vitest';
import { collect, crash, world } from '../helpers.js';
import { AUTHORITY_PROTOCOL, HostAuthority, type AuthorityEngine, type HostJournal } from '../../src/sessions/host-authority.js';
import { openSeat } from '../../src/storage/seats.js';
import { MemoryStorage } from '../../src/storage/kv.js';
import { MemoryLocks } from '../../src/storage/locks.js';
import type { Room } from '../../src/room/room.js';

interface Arena {
  players: Record<number, { name: string; hp: number }>;
  log: string[];
}
type Action = { hit: number } | { heal: true };

const arena: AuthorityEngine<Arena, Action> = {
  init: () => ({ players: {}, log: [] }),
  join: (s, seat, meta) => ({ ...s, players: { ...s.players, [seat]: { name: String(meta.name ?? seat), hp: 10 } }, log: [...s.log, `join ${seat}`] }),
  leave: (s, seat) => {
    const players = { ...s.players };
    delete players[seat];
    return { ...s, players, log: [...s.log, `leave ${seat}`] };
  },
  validateAction: (a) => !!a && typeof a === 'object',
  apply: (s, seat, a) => {
    if ('hit' in a) {
      const target = s.players[a.hit];
      if (!target) return 'no such player';
      if (a.hit === seat) return null;
      return { ...s, players: { ...s.players, [a.hit]: { ...target, hp: target.hp - 1 } }, log: [...s.log, `${seat} hits ${a.hit}`] };
    }
    return { ...s, players: { ...s.players, [seat]: { ...s.players[seat], hp: s.players[seat].hp + 1 } }, log: [...s.log, `${seat} heals`] };
  },
};

type HA = HostAuthority<Arena, Action>;

async function setup(guests: number, maxSeats = 16) {
  const w = world();
  const rh = await w.join();
  const host: HA = new HostAuthority({ room: rh, engine: arena, role: 'host', meta: { name: 'Host' }, clock: w.clock, maxSeats });
  const gs: HA[] = [];
  const rooms: Room[] = [];
  for (let i = 0; i < guests; i++) {
    const r = await w.join();
    rooms.push(r);
    gs.push(new HostAuthority({ room: r, engine: arena, role: 'guest', meta: { name: `G${i}` }, clock: w.clock }));
  }
  return { w, rh, host, gs, rooms };
}

async function journal(role: 'host' | 'guest') {
  const storage = new MemoryStorage();
  const locks = new MemoryLocks();
  const open = async () => (await openSeat<HostJournal<Arena>>({ app: 'test-game', room: 'ABCDEFGHJK', role, storage, locks }))!;
  return { storage, open, seat: await open() };
}

describe('host authority', () => {
  it('a destroyed authority cannot act, release or change a resumed host journal', async () => {
    const w = world();
    const { seat } = await journal('host');
    const room = await w.join({ identity: seat.identity });
    const opts = { room, engine: arena, role: 'host' as const, seat, clock: w.clock };
    const old = new HostAuthority(opts);
    const guest = new HostAuthority({ room: await w.join(), engine: arena, role: 'guest', clock: w.clock });
    await w.run(3000);
    old.destroy();
    guest.destroy();
    const current = new HostAuthority(opts);
    expect(current.act({ heal: true })).toBe(2);
    expect([old.act({ hit: 1 }), old.release(guest.room.peerId), guest.act({ heal: true })]).toEqual([null, false, null]);
    expect(seat.journal!.state).toEqual(current.state);
  });

  it('does not send a queued join after immediate destroy', async () => {
    const { w, host } = await setup(0);
    const room = await w.join();
    await w.run(2000);
    const guest = new HostAuthority({ room, engine: arena, role: 'guest', host: host.host!, clock: w.clock });
    guest.destroy();
    await w.run(500);
    expect(host.seats[room.peerId]).toBeUndefined();
  });

  it('refuses to resume incompatible host journals without replacing them or assigning seat zero to a guest', async () => {
    const w = world();
    const { seat } = await journal('host');
    const room = await w.join({ identity: seat.identity, link: { maxMessageBytes: 1024 } });
    const opts = { room, engine: arena, role: 'host' as const, seat, clock: w.clock, maxSeats: 2 };
    const host = new HostAuthority(opts);
    host.destroy();
    const saved = seat.journal!;
    const other = (await w.join()).peerId;
    for (const damaged of [
      { ...saved, code: 'different' }, { ...saved, state: null }, { ...saved, seq: -1 },
      { ...saved, seats: {} }, { ...saved, seats: { ...saved.seats, [other]: 0 } },
      { ...saved, seats: { ...saved.seats, [other]: 2 } },
      { ...saved, seats: { ...saved.seats, [other]: 1 }, answered: { [other]: [['request', null] as [string, unknown]] } },
      { ...saved, state: { ...saved.state!, log: ['x'.repeat(1024)] } },
    ]) {
      seat.save(damaged);
      expect(() => new HostAuthority(opts)).toThrow(/host journal/);
      expect(seat.journal).toEqual(damaged);
    }
  });

  it('keeps the host pin but not a damaged guest seat on reload', async () => {
    const w = world();
    const { seat } = await journal('guest');
    const room = await w.join({ identity: seat.identity });
    const host = await w.join();
    seat.save({ v: 1, code: room.code, role: 'guest', host: host.peerId, seq: 1, seats: { [room.peerId]: 0 }, state: arena.init() });
    const guest = new HostAuthority({ room, seat, role: 'guest', engine: arena, clock: w.clock });
    expect(guest.host).toBe(host.peerId);
    expect(guest.seatNumber).toBeNull();
    expect(guest.state).toBeNull();
    expect(guest.act({ heal: true })).toBeNull();
  });

  it('refuses to start if the initial host state cannot be committed', async () => {
    const w = world();
    const { storage, seat } = await journal('host');
    const room = await w.join({ identity: seat.identity });
    storage.failWrites = true;
    expect(() => new HostAuthority({ room, engine: arena, role: 'host', seat, clock: w.clock })).toThrow(/commit/);
    expect(seat.journal).toBeNull();
  });

  it('publishes neither ownership changes nor actions until the host commits them', async () => {
    const w = world();
    const { storage, seat } = await journal('host');
    const room = await w.join({ identity: seat.identity });
    const host = new HostAuthority({ room, engine: arena, role: 'host', seat, clock: w.clock });
    const changes: number[] = [];
    let errors = 0;
    host.on('state', (_, info) => changes.push(info.seq));
    host.on('storage-error', () => errors++);
    storage.failWrites = true;
    const g = new HostAuthority({ room: await w.join(), engine: arena, role: 'guest', clock: w.clock });
    await w.run(3000);
    expect(g.seatNumber).toBeNull();
    expect(host.seats).toEqual({ [room.peerId]: 0 });
    expect(changes).toEqual([]);
    expect(errors).toBeGreaterThan(0);
    storage.failWrites = false;
    await w.run(3000);
    expect(g.seatNumber).toBe(1);
    const before = seat.journal;
    errors = 0;
    storage.failWrites = true;
    const rejected: string[] = [];
    const accepted: string[] = [];
    g.on('rejected', (r) => rejected.push(r.reason));
    g.on('accepted', (r) => accepted.push(r.id));
    g.act({ hit: 0 });
    await w.run(500);
    expect(host.act({ heal: true })).toBeNull();
    expect(host.release(g.room.peerId)).toBe(false);
    await w.run(500);
    expect(errors).toBe(3);
    expect(rejected).toEqual(['storage']);
    expect(accepted).toEqual([]);
    expect(changes).toEqual([1]);
    expect(host.version).toBe(1);
    expect(host.seats[g.room.peerId]).toBe(1);
    expect(g.seatNumber).toBe(1);
    expect(host.state).toEqual(before!.state);
    expect(g.state).toEqual(before!.state);
    expect(seat.journal).toEqual(before);
    storage.failWrites = false;
    const id = g.act({ hit: 0 });
    await w.run(500);
    expect(accepted).toEqual([id]);
    expect(seat.journal!.answered![g.room.peerId]).toContainEqual([id, { v: AUTHORITY_PROTOCOL, t: 'ok', id, seq: 2 }]);
    expect(seat.journal!.state!.players[0].hp).toBe(9);
  });

  it('answers and returns each original sequence even if a state listener acts again', async () => {
    const { w, host, gs: [g] } = await setup(1);
    await w.run(3000);
    const accepted: number[] = [];
    g.on('accepted', (r) => accepted.push(r.seq));
    host.on('state', (_, { seq }) => {
      if (seq === 2 || seq === 4) host.act({ heal: true });
    });
    g.act({ hit: 0 });
    await w.run(500);
    expect(accepted).toEqual([2]);
    expect(host.act({ hit: 1 })).toBe(4);
    expect(host.version).toBe(5);
    await w.run(500);
    expect(g.state).toEqual(host.state);
  });

  it('a reentrant release during join cannot be undone by a late welcome', async () => {
    const { w, host } = await setup(0);
    const room = await w.join();
    host.on('state', (_, { kind }) => {
      if (kind === 'join') host.release(room.peerId);
    });
    const g = new HostAuthority({ room, engine: arena, role: 'guest', clock: w.clock });
    await w.run(6000);
    expect(host.version).toBe(2);
    expect(g.seatNumber).toBeNull();
    expect(g.state).toBeNull();
  });

  it('releases even without a leave hook, forgets answers, and stops sending acts to the former occupant', async () => {
    const w = world();
    const { seat } = await journal('host');
    const engine = { ...arena, leave: undefined };
    const host = new HostAuthority({ room: await w.join({ identity: seat.identity }), engine, role: 'host', seat, clock: w.clock });
    const { seat: guestSeat } = await journal('guest');
    const g = new HostAuthority({ room: await w.join({ identity: guestSeat.identity }), engine, role: 'guest', seat: guestSeat, clock: w.clock });
    await w.run(3000);
    g.act({ heal: true });
    await w.run(500);
    expect(seat.journal!.answered![g.room.peerId]).toHaveLength(1);
    let released = 0;
    g.on('released', () => released++);
    // A request already in flight must not be retried after the leave.
    const requests = collect<{ t: string }>(host.room, 'ha');
    g.act({ heal: true });
    expect(host.release(g.room.peerId)).toBe(true);
    await w.run(500);
    expect(released).toBe(1);
    expect(g.seatNumber).toBeNull();
    expect(g.state).toBeNull();
    expect(g.act({ hit: 0 })).toBeNull();
    expect(guestSeat.journal).toMatchObject({ state: null, seats: {} });
    expect(seat.journal!.answered).toEqual({});
    const messages = collect<{ t: string }>(g.room, 'ha');
    const replacement = new HostAuthority({ room: await w.join(), engine, role: 'guest', clock: w.clock });
    await w.run(6000);
    expect(replacement.seatNumber).toBe(1);
    expect(g.seatNumber).toBeNull();
    expect(messages.some((m) => m.t === 'act')).toBe(false);
    expect(requests.filter((m) => m.t === 'req')).toHaveLength(1);
  });

  it('does not reseat a released guest when a cached-seat join retry is in flight', async () => {
    const w = world({ media: { direct: { direct: true, latency: 15 } } });
    const host = new HostAuthority({ room: await w.join(), engine: arena, role: 'host', clock: w.clock });
    const { seat } = await journal('guest');
    const room = await w.join({ identity: seat.identity });
    const opts = { room, engine: arena, role: 'guest' as const, seat, clock: w.clock };
    const guest = new HostAuthority(opts);
    await w.run(3000);
    expect(guest.seatNumber).toBe(1);
    guest.destroy();

    w.net.set('direct', { latency: 1200 });
    const joins = collect<{ t: string }>(host.room, 'ha');
    const restored = new HostAuthority(opts);
    const seen: string[] = [];
    restored.on('seat', () => seen.push('seat'));
    restored.on('released', () => seen.push('released'));
    // The host received the first join, but the welcome is still in flight at the 2s retry.
    await w.run(2100);
    expect(host.release(room.peerId)).toBe(true);
    await w.run(6000);
    expect(joins.filter((m) => m.t === 'join')).toHaveLength(2);
    expect(seen).toEqual(['seat', 'released']);
    expect(host.seats[room.peerId]).toBeUndefined();
    expect(restored.seatNumber).toBeNull();
  });

  it('accepts legacy joins without an attempt id again after a room restart', async () => {
    const { w, host } = await setup(0);
    const room = await w.join();
    await w.run(1500);
    const join = (r: Room) => r.channel('ha').send(host.room.peerId, { v: AUTHORITY_PROTOCOL, t: 'join', meta: {} });
    join(room);
    await w.run(500);
    expect(host.release(room.peerId)).toBe(true);
    join(room);
    await w.run(500);
    expect(host.seats[room.peerId]).toBeUndefined();
    crash(room);
    const restarted = await w.join({ identity: room.identity });
    await w.run(1500);
    join(restarted);
    await w.run(500);
    expect(host.seats[room.peerId]).toBe(1);
  });

  it('retries a refused rejoin even when a restored guest has a cached seat', async () => {
    const { w, host } = await setup(0);
    const { seat } = await journal('guest');
    const room = await w.join({ identity: seat.identity });
    const opts = { room, engine: arena, role: 'guest' as const, seat, clock: w.clock };
    const guest = new HostAuthority(opts);
    await w.run(3000);
    guest.destroy();
    expect(host.release(room.peerId)).toBe(true);
    await w.run(500);
    const send = room.send.bind(room);
    let refused = false;
    vi.spyOn(room, 'send').mockImplementation((p, data, options) => {
      if (!refused && (data as { t: string }).t === 'join') {
        refused = true;
        return false;
      }
      return send(p, data, options);
    });
    const restored = new HostAuthority(opts);
    expect(restored.seatNumber).toBe(1);
    await w.run(6000);
    expect(refused).toBe(true);
    expect(host.seats[room.peerId]).toBe(1);
    expect(restored.state).toEqual(host.state);
  });

  it('a full room invalidates the saved seat of a guest released while offline', async () => {
    const { w, host } = await setup(0, 2);
    const { seat } = await journal('guest');
    const room = await w.join({ identity: seat.identity });
    const guest = new HostAuthority({ room, engine: arena, role: 'guest', seat, clock: w.clock });
    await w.run(3000);
    guest.destroy();
    crash(room);
    expect(host.release(room.peerId)).toBe(true);
    const replacement = new HostAuthority({ room: await w.join(), engine: arena, role: 'guest', clock: w.clock });
    await w.run(3000);
    expect(replacement.seatNumber).toBe(1);
    const restored = new HostAuthority({ room: await w.join({ identity: seat.identity }), engine: arena, role: 'guest', seat, clock: w.clock });
    await w.run(3000);
    expect(restored.seatNumber).toBeNull();
    expect(restored.act({ hit: 0 })).toBeNull();
    expect(restored.state).toBeNull();
    expect(seat.journal!.seats).toEqual({});
  });

  it('never restores another pinned host’s state, seat or sequence', async () => {
    const { w, host } = await setup(0);
    const { seat } = await journal('guest');
    const room = await w.join({ identity: seat.identity });
    const guest = new HostAuthority({ room, engine: arena, role: 'guest', seat, clock: w.clock });
    await w.run(3000);
    expect(guest.seatNumber).toBe(1);
    guest.destroy();
    const other = await w.join();
    for (const pin of [other.peerId.slice(0, 8), other.peerId]) {
      const restored = new HostAuthority({ room, engine: arena, role: 'guest', host: pin, seat, clock: w.clock });
      expect(restored.host).not.toBe(host.host);
      expect(restored.seatNumber).toBeNull();
      expect(restored.state).toBeNull();
      expect(restored.version).toBe(0);
      expect(restored.act({ hit: 0 })).toBeNull();
      restored.destroy();
    }
  });

  it('bounds retries by the oldest unanswered request across a host reload', async () => {
    const w = world();
    const { seat, open } = await journal('host');
    const room = await w.join({ identity: seat.identity });
    const host = new HostAuthority({ room, engine: arena, role: 'host', seat, clock: w.clock });
    const g = new HostAuthority({ room: await w.join(), engine: arena, role: 'guest', clock: w.clock });
    await w.run(3000);
    // An individually refused send must not let newer acknowledgements slide the window past it.
    const send = room.send.bind(room);
    const first = g.act({ heal: true });
    vi.spyOn(room, 'send').mockImplementation((p, data, opts) => {
      const m = data as { t: string; id: string };
      if (m.t === 'ok' && m.id === first) return false;
      return send(p, data, opts);
    });
    let accepted = 0;
    g.on('accepted', () => accepted++);
    for (let i = 1; i < 50; i++) expect(g.act({ heal: true })).toBeTruthy();
    await w.run(1500);
    expect(accepted).toBe(49);
    expect(g.act({ heal: true })).toBeNull();
    expect(host.state!.players[1].hp).toBe(60);
    crash(room);
    host.destroy();
    await seat.release();
    const reopened = await open();
    const restored = new HostAuthority({ room: await w.join({ identity: reopened.identity }), engine: arena, role: 'host', seat: reopened, clock: w.clock });
    await w.run(6500);
    expect(accepted).toBe(50);
    expect(restored.state!.players[1].hp).toBe(60);
    expect(g.act({ heal: true })).toBeTruthy();
    await w.run(500);
    expect(restored.state!.players[1].hp).toBe(61);
    // A delayed copy of the first request after 51 commits must still fit the durable window.
    restored.destroy();
    const again = new HostAuthority({ room: restored.room, engine: arena, role: 'host', seat: reopened, clock: w.clock });
    g.room.send(again.room.peerId, { v: AUTHORITY_PROTOCOL, t: 'req', id: first, action: { heal: true } }, { channel: 'ha' });
    await w.run(500);
    expect(again.state!.players[1].hp).toBe(61);
  });

  it('does not report a healthy host offline when heartbeatMs is below the timer resolution', async () => {
    const w = world();
    const opts = { engine: arena, clock: w.clock, heartbeatMs: 50 };
    const host = new HostAuthority({ ...opts, room: await w.join(), role: 'host' });
    const guest = new HostAuthority({ ...opts, room: await w.join(), role: 'guest' });
    const seen: boolean[] = [];
    guest.on('host', ({ online }) => seen.push(online));
    await w.run(3000);
    expect(seen).toEqual([true]);
    host.destroy();
    await w.run(3000);
    expect(seen).toEqual([true, false]);
  });

  it('seats guests and keeps every copy equal', async () => {
    const { w, host, gs } = await setup(2);
    await w.run(4000);
    expect(gs.map((g) => g.seatNumber).sort()).toEqual([1, 2]);
    expect(gs[0].act({ hit: 0 })).toBeTruthy();
    host.act({ hit: gs[1].seatNumber! });
    gs[1].act({ heal: true });
    await w.run(2000);
    for (const g of gs) expect(g.state).toEqual(host.state);
    expect(host.state!.players[0].hp).toBe(9);
    expect(host.state!.log.at(-1)).toMatch(/heals|hits/);
  });

  it('does not send an edited action on retry or queue an untransferable request', async () => {
    const w = world();
    const opts = { link: { maxMessageBytes: 1200 } };
    const engine: AuthorityEngine<{ value: string }, { value: string }> = {
      init: () => ({ value: '' }), apply: (_, _seat, action) => action,
    };
    const host = new HostAuthority({ room: await w.join(opts), engine, role: 'host', clock: w.clock });
    const guest = new HostAuthority({ room: await w.join(opts), engine, role: 'guest', clock: w.clock });
    await w.run(3000);
    expect(guest.act({ value: 'x'.repeat(1300) })).toBeNull();
    const action = { value: 'original' };
    const send = guest.room.send.bind(guest.room);
    guest.room.send = () => false;
    expect(guest.act(action)).toBeTruthy();
    guest.room.send = send;
    action.value = 'edited';
    await w.run(6000);
    expect(host.state).toEqual({ value: 'original' });
  });

  it('never acknowledges a state that cannot be sent in a snapshot', async () => {
    const w = world();
    const opts = { link: { maxMessageBytes: 1200 } };
    const engine: AuthorityEngine<{ text: string }, number> = {
      init: () => ({ text: '' }), apply: (_, _seat, count) => ({ text: 'x'.repeat(count) }),
    };
    const host = new HostAuthority({ room: await w.join(opts), engine, role: 'host', clock: w.clock });
    const guest = new HostAuthority({ room: await w.join(opts), engine, role: 'guest', clock: w.clock });
    await w.run(3000);
    const rejected: string[] = [];
    guest.on('rejected', ({ reason }) => rejected.push(reason));
    const before = host.version;
    expect(guest.act(1500)).toBeTruthy();
    await w.run(1000);
    expect(rejected).toEqual(['too large']);
    expect(host.act(1500)).toBeNull();
    expect(host.version).toBe(before);
    expect(host.state).toEqual({ text: '' });
    expect(guest.state).toEqual(host.state);
  });

  it('rejects actions when the validator throws without wedging a guest request', async () => {
    const w = world();
    const engine = { ...arena, validateAction: (action: unknown) => (action as Action).hasOwnProperty('heal') };
    const host = new HostAuthority({ room: await w.join(), engine, role: 'host', clock: w.clock });
    const guest = new HostAuthority({ room: await w.join(), engine, role: 'guest', clock: w.clock });
    await w.run(3000);
    const rejected: string[] = [];
    guest.on('rejected', ({ reason }) => rejected.push(reason));
    guest.act(null as unknown as Action);
    await w.run(500);
    expect(rejected).toEqual(['invalid']);
    expect(host.act(null as unknown as Action)).toBeNull();
    expect(host.version).toBe(1);
  });

  it('returns a transferable rejection even if the engine reason is oversized', async () => {
    const w = world();
    const opts = { link: { maxMessageBytes: 1024 } };
    const engine = { ...arena, apply: () => 'é'.repeat(600) };
    const host = new HostAuthority({ room: await w.join(opts), engine, role: 'host', clock: w.clock });
    const guest = new HostAuthority({ room: await w.join(opts), engine, role: 'guest', clock: w.clock });
    await w.run(3000);
    const rejected: string[] = [];
    guest.on('rejected', ({ reason }) => rejected.push(reason));
    guest.act({ heal: true });
    await w.run(6000);
    expect(rejected).toEqual(['too large']);
    expect(host.version).toBe(1);
  });

  it('ignores malformed host announcements before pinning and malformed state or acknowledgments afterwards', async () => {
    const w = world();
    const room = await w.join();
    const peer = await w.join();
    const guest = new HostAuthority({ room, engine: arena, role: 'guest', clock: w.clock });
    await w.run(2000);
    const send = (msg: object) => peer.send(room.peerId, { v: AUTHORITY_PROTOCOL, ...msg }, { channel: 'ha' });
    send({ t: 'host' });
    await w.run(500);
    expect(guest.host).toBeNull();
    send({ t: 'host', seq: 1, hash: 'test' });
    send({ t: 'welcome', seat: 0, seq: 1, state: arena.init() });
    await w.run(500);
    expect(guest.seatNumber).toBeNull();
    send({ t: 'welcome', seat: 1, seq: 1, state: arena.init() });
    await w.run(500);
    const accepted: number[] = [];
    guest.on('accepted', ({ seq }) => accepted.push(seq));
    const id = guest.act({ heal: true });
    send({ t: 'ok', id, seq: -1 });
    send({ t: 'ok', id, seq: 2 });
    send({ t: 'snap', seq: 3 });
    send({ t: 'act', seq: 4, seat: 1, kind: 'leave' });
    await w.run(500);
    expect(accepted).toEqual([2]);
    expect(guest.version).toBe(1);
    expect(guest.state).toEqual(arena.init());
  });

  it('rejects invalid actions with a reason', async () => {
    const { w, gs } = await setup(1);
    await w.run(3000);
    const reasons: string[] = [];
    gs[0].on('rejected', (r) => reasons.push(r.reason));
    gs[0].act({ hit: 7 });
    gs[0].act({ hit: gs[0].seatNumber! });
    await w.run(1000);
    expect(reasons).toEqual(['no such player', 'rejected']);
  });

  it('repairs a diverged guest with a snapshot', async () => {
    const { w, host, gs } = await setup(1);
    await w.run(3000);
    const desyncs: number[] = [];
    gs[0].on('desync', (d) => desyncs.push(d.seq));
    // corrupt the guest's shadow copy
    (gs[0] as unknown as { _state: Arena })._state = { players: {}, log: ['garbage'] };
    host.act({ heal: true });
    await w.run(2000);
    expect(desyncs).toHaveLength(1);
    expect(gs[0].state).toEqual(host.state);
  });

  it('a late joiner gets the current state', async () => {
    const { w, host, gs } = await setup(1);
    await w.run(3000);
    for (let i = 0; i < 5; i++) host.act({ hit: 1 });
    await w.run(1000);
    const r = await w.join();
    const late: HA = new HostAuthority({ room: r, engine: arena, role: 'guest', meta: { name: 'Late' }, clock: w.clock });
    await w.run(4000);
    expect(late.seatNumber).toBe(2);
    expect(late.state).toEqual(host.state);
    expect(gs[0].state).toEqual(host.state);
  });

  it('a guest that reloads with its seat identity keeps its seat', async () => {
    const { w, host } = await setup(0);
    const storage = new MemoryStorage();
    const locks = new MemoryLocks();
    let seat = (await openSeat<HostJournal<Arena>>({ app: 'test-game', room: 'ABCDEFGHJK', role: 'guest', storage, locks }))!;
    let room = await w.join({ identity: seat.identity });
    let g: HA = new HostAuthority({ room, engine: arena, role: 'guest', seat, clock: w.clock });
    await w.run(3000);
    const mine = g.seatNumber;
    expect(mine).toBe(1);
    crash(room);
    g.destroy();
    await seat.release();
    seat = (await openSeat<HostJournal<Arena>>({ app: 'test-game', room: 'ABCDEFGHJK', role: 'guest', storage, locks }))!;
    room = await w.join({ identity: seat.identity });
    g = new HostAuthority({ room, engine: arena, role: 'guest', seat, clock: w.clock });
    await w.run(4000);
    expect(g.seatNumber).toBe(mine);
    expect(Object.keys(host.state!.players)).toEqual(['0', '1']);
  });

  it('turns guests away when full', async () => {
    const { w, gs } = await setup(2, 2);
    const full: number[] = [];
    gs.forEach((g, i) => g.on('full', () => full.push(i)));
    await w.run(4000);
    expect(gs.filter((g) => g.seatNumber !== null)).toHaveLength(1);
    expect(full).toHaveLength(1);
  });

  it('the host resumes from its journal and guests follow', async () => {
    const w = world();
    const storage = new MemoryStorage();
    const locks = new MemoryLocks();
    let seat = (await openSeat<HostJournal<Arena>>({ app: 'test-game', room: 'ABCDEFGHJK', role: 'host', storage, locks }))!;
    let rh = await w.join({ identity: seat.identity });
    let host: HA = new HostAuthority({ room: rh, engine: arena, role: 'host', seat, clock: w.clock });
    const g: HA = new HostAuthority({ room: await w.join(), engine: arena, role: 'guest', clock: w.clock });
    await w.run(3000);
    g.act({ hit: 0 });
    await w.run(1000);
    const before = host.state;
    crash(rh);
    host.destroy();
    await seat.release();
    await w.run(3000);
    seat = (await openSeat<HostJournal<Arena>>({ app: 'test-game', room: 'ABCDEFGHJK', role: 'host', storage, locks }))!;
    rh = await w.join({ identity: seat.identity });
    host = new HostAuthority({ room: rh, engine: arena, role: 'host', seat, clock: w.clock });
    expect(host.state).toEqual(before);
    await w.run(4000);
    expect(g.act({ heal: true })).toBeTruthy();
    await w.run(2000);
    expect(g.state).toEqual(host.state);
    expect(host.state!.players[1].hp).toBe(11);
  });
});
