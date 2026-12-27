import { describe, expect, it } from 'vitest';
import { collect, crash, world, CODE } from '../helpers.js';
import { Identity } from '../../src/identity.js';
import type { Room } from '../../src/room/room.js';
import { roomSecrets } from '../../src/room/secrets.js';
import { decodeHello, encodeHello } from '../../src/room/frames.js';

describe('room', () => {
  it('isolates a synchronous path failure and opens the remaining paths', async () => {
    const w = world();
    const unavailable = () => {
      throw new Error('unavailable');
    };
    const room = await w.join({ paths: [w.net.path('direct'), unavailable, w.net.path('relay')] });
    expect(room.pathInfo().map((p) => p.name)).toEqual(['direct', 'relay']);
  });

  it('closes all opened paths when names collide', async () => {
    const w = world();
    const first = w.net.attach('relay', Identity.generate().peerId);
    const second = w.net.attach('relay', Identity.generate().peerId);
    const other = w.net.attach('direct', Identity.generate().peerId);
    await expect(w.join({ paths: [first, () => second, async () => other] })).rejects.toThrow(/two paths named/);
    expect([first.closed, second.closed, other.closed]).toEqual([true, true, true]);
  });

  it('rejects invalid metadata without leaking paths or replacing a working announcement', async () => {
    const w = world();
    const path = w.net.attach('direct', Identity.generate().peerId);
    const meta = { blob: 'x'.repeat(2000) };
    await expect(w.join({ paths: [path], meta })).rejects.toThrow(/too large/);
    expect(path.closed).toBe(true);
    const a = await w.join({ meta: { name: 'Ann' } });
    expect(() => a.setMeta(meta)).toThrow(/too large/);
    const b = await w.join();
    await w.run(1000);
    expect(b.getPeer(a.peerId)?.meta).toEqual({ name: 'Ann' });
  });

  it('rejects waitForPeer when closing and removes pending listeners and timers', async () => {
    const w = world();
    const room = await w.join();
    const pending = expect(room.waitForPeer()).rejects.toThrow(/closed/);
    const timed = expect(room.waitForPeer(5000)).rejects.toThrow(/closed/);
    const closing = room.leave();
    expect(room.events.listenerCount('peer-join')).toBe(0);
    await expect(room.waitForPeer()).rejects.toThrow(/closed/);
    await Promise.all([closing, pending, timed, w.run(200)]);
    expect(w.clock.pending).toBe(0);
    await expect(room.waitForPeer()).rejects.toThrow(/closed/);
  });

  it('two peers find each other and talk over the direct path', async () => {
    const w = world();
    const a = await w.join({ meta: { name: 'Ann' } });
    const b = await w.join({ meta: { name: 'Bob' } });
    const joined: string[] = [];
    a.on('peer-join', (p) => joined.push(`a:${p.meta.name}`));
    b.on('peer-join', (p) => joined.push(`b:${p.meta.name}`));
    const gotA = collect(a);
    const gotB = collect(b);
    await w.run(3000);
    expect(joined.sort()).toEqual(['a:Bob', 'b:Ann']);
    expect(a.send(b.peerId, { hi: 1 })).toBe(true);
    b.send(a.peerId, 'yo');
    await w.run(500);
    expect(gotB).toEqual([{ hi: 1 }]);
    expect(gotA).toEqual(['yo']);
    expect(a.getPeer(b.peerId)?.route).toBe('direct');
    expect(a.getPeer(b.peerId)?.paths.sort()).toEqual(['direct', 'relay']);
  });

  it('a room of five is a full mesh', async () => {
    const w = world();
    const rooms: Room[] = [];
    for (let i = 0; i < 5; i++) rooms.push(await w.join({ meta: { i } }));
    const inbox = rooms.map((r) => collect<number>(r));
    await w.run(5000);
    for (const r of rooms) expect(r.getPeers()).toHaveLength(4);
    rooms.forEach((r, i) => r.broadcast(i));
    await w.run(1000);
    inbox.forEach((got, i) => expect(got.sort()).toEqual([0, 1, 2, 3, 4].filter((x) => x !== i)));
  });

  it('works over the relay alone, and moves there when the direct path dies', async () => {
    const w = world();
    const a = await w.join();
    const b = await w.join();
    const got = collect<number>(b);
    await w.run(3000);
    for (let i = 0; i < 10; i++) a.send(b.peerId, i);
    await w.run(200);
    w.net.freeze('direct', b.peerId);
    for (let i = 10; i < 20; i++) a.send(b.peerId, i);
    await w.run(3000);
    expect(got).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(a.getPeer(b.peerId)?.route).toBe('relay');
    w.net.freeze('direct', b.peerId, false);
    await w.run(6000);
    expect(a.getPeer(b.peerId)?.route).toBe('direct');
  });

  it('relay-only peers link up', async () => {
    const w = world();
    const a = await w.join({ media: ['relay'] });
    const b = await w.join({ media: ['relay'] });
    const got = collect(b);
    await w.run(3000);
    a.send(b.peerId, 'over relay');
    await w.run(1000);
    expect(got).toEqual(['over relay']);
    expect(a.getPeer(b.peerId)?.route).toBe('relay');
  });

  it('marks silent peers away, then back, then gone', async () => {
    const w = world();
    const a = await w.join({ awayMs: 12_000, leaveMs: 40_000 });
    const b = await w.join();
    const events: string[] = [];
    a.on('peer-away', () => events.push('away'));
    a.on('peer-back', () => events.push('back'));
    a.on('peer-leave', (_p, reason) => events.push(`leave:${reason}`));
    await w.run(3000);
    w.net.freeze('direct', b.peerId);
    w.net.freeze('relay', b.peerId);
    await w.run(14_000);
    expect(events).toEqual(['away']);
    w.net.freeze('direct', b.peerId, false);
    w.net.freeze('relay', b.peerId, false);
    await w.run(5000);
    expect(events).toEqual(['away', 'back']);
    w.net.freeze('direct', b.peerId);
    w.net.freeze('relay', b.peerId);
    await w.run(45_000);
    expect(events).toEqual(['away', 'back', 'away', 'leave:timeout']);
    expect(a.getPeers()).toHaveLength(0);
  });

  it('says goodbye on leave', async () => {
    const w = world();
    const a = await w.join();
    const b = await w.join();
    await w.run(3000);
    const reasons: string[] = [];
    a.on('peer-leave', (_p, r) => reasons.push(r));
    await Promise.all([b.leave(), w.run(500)]);
    expect(reasons).toEqual(['bye']);
  });

  it('never links incompatible protocol versions', async () => {
    const w = world();
    const a = await w.join();
    const b = await w.join({ app: { id: 'test-game', protocol: 2, version: '2.0' } });
    const seen: unknown[] = [];
    a.on('incompatible', (i) => seen.push(i.theirs.protocol));
    b.on('incompatible', (i) => seen.push(i.theirs.protocol));
    await w.run(5000);
    expect(a.getPeers()).toHaveLength(0);
    expect(b.getPeers()).toHaveLength(0);
    expect(seen.sort()).toEqual([1, 2]);
  });

  it('detects a reload of the peer and keeps talking to the new page', async () => {
    const w = world();
    const id = Identity.generate();
    const a = await w.join();
    const b1 = await w.join({ identity: id });
    await w.run(3000);
    const restarts: string[] = [];
    a.on('peer-restart', (p) => restarts.push(p.id));
    // b1 crashes: no goodbye
    crash(b1);
    await w.run(2000);
    const b2 = await w.join({ identity: id });
    const got = collect(b2);
    await w.run(3000);
    expect(restarts).toEqual([id.peerId]);
    a.send(id.peerId, 'after reload');
    await w.run(1000);
    expect(got).toEqual(['after reload']);
  });

  it('ignores an old hello replayed by an eavesdropper', async () => {
    const w = world();
    const id = Identity.generate();
    const tap = w.net.attach('relay', Identity.generate().peerId);
    const captured: Uint8Array[] = [];
    tap.events.on('frame', (f) => {
      if (f[0] === 1) captured.push(f);
    });
    const a = await w.join();
    const b1 = await w.join({ identity: id });
    await w.run(3000);
    const secrets = await roomSecrets('test-game', CODE, 1000);
    const oldHello = captured.find((f) => {
      const r = decodeHello(secrets, f, w.clock.now());
      return r.ok && r.hello.from === id.peerId;
    })!;
    expect(oldHello).toBeTruthy();
    // b reloads; then the attacker replays the hello of the first page
    crash(b1);
    const b2 = await w.join({ identity: id });
    const got = collect(b2);
    await w.run(3000);
    const restarts: number[] = [];
    a.on('peer-restart', () => restarts.push(1));
    tap.send(null, oldHello);
    await w.run(500);
    expect(restarts).toEqual([]);
    a.send(id.peerId, 'still linked');
    await w.run(1000);
    expect(got).toEqual(['still linked']);
  });

  it('refuses peers beyond capacity', async () => {
    const w = world();
    const a = await w.join({ maxPeers: 2 });
    const b = await w.join({ maxPeers: 2 });
    await w.run(3000);
    const c = await w.join({ maxPeers: 2 });
    const full: string[] = [];
    c.on('full', (i) => full.push(i.peer));
    const joined: string[] = [];
    c.on('peer-join', (p) => joined.push(p.id));
    await w.run(48_000); // several presence broadcasts from both full peers
    expect(a.getPeers().map((p) => p.id)).toEqual([b.peerId]);
    expect(full.length).toBeGreaterThan(0);
    expect(c.getPeers()).toHaveLength(0);
    expect(joined).toEqual([]);
    await Promise.all([b.leave(), w.run(5000)]);
    expect(joined).toEqual([a.peerId]);
    expect(a.getPeers().map((p) => p.id)).toEqual([c.peerId]);
    const got = collect(a);
    expect(c.send(a.peerId, 'admitted')).toBe(true);
    await w.run(500);
    expect(got).toEqual(['admitted']);
  });

  it('a delayed full rejection withdraws a one-sided link until a directed admission', async () => {
    const w = world({ media: { relay: { latency: 1 } } });
    const a = await w.join();
    const id = Identity.generate();
    const path = w.net.attach('relay', id.peerId);
    const send = async (to: string | null, reject?: 'full') => {
      const body = { sid: '1111111111111111', at: w.clock.now(), to, app: a.app, hints: {}, meta: {}, reject };
      path.send(a.peerId, encodeHello(id, a.secrets, body));
      await w.run(50);
    };
    await send(null);
    expect(a.getPeers()).toHaveLength(1);
    await send(a.peerId, 'full');
    await send(null);
    expect(a.getPeers()).toEqual([]);
    await send(a.peerId);
    expect(a.getPeers()).toHaveLength(1);
  });

  it('keeps channels apart and survives heavy relay loss', async () => {
    const w = world({ media: { relay: { latency: 150, jitter: 300, loss: 0.3, duplicate: 0.2 } } });
    const a = await w.join();
    const b = await w.join();
    const game = collect<number>(b, 'game');
    const chat = collect<string>(b, 'chat');
    await w.run(10_000);
    for (let i = 0; i < 30; i++) {
      a.channel('game').send(b.peerId, i);
      if (i % 3 === 0) a.channel('chat').send(b.peerId, `m${i}`);
    }
    await w.run(30_000);
    expect(game).toEqual(Array.from({ length: 30 }, (_, i) => i));
    expect(chat).toEqual(['m0', 'm3', 'm6', 'm9', 'm12', 'm15', 'm18', 'm21', 'm24', 'm27']);
  });

  it('rejects joining with the wrong code', async () => {
    const w = world();
    const a = await w.join();
    const b = await w.join({ code: 'ZZZZZZZZZZ' });
    await w.run(5000);
    expect(a.getPeers()).toHaveLength(0);
    expect(b.getPeers()).toHaveLength(0);
    expect(CODE).not.toBe('ZZZZZZZZZZ');
  });
});

describe('room hardening', () => {
  it('a replayed DATA frame does not keep a crashed peer alive', async () => {
    const w = world({ media: { relay: { latency: 50 } } });
    const tap = w.net.attach('relay', Identity.generate().peerId);
    const frames: Uint8Array[] = [];
    const a = await w.join();
    const b = await w.join();
    w.net.observe('relay', (f, from) => f[0] === 2 && from === a.peerId && frames.push(f));
    await w.run(5000);
    const fromA = frames;
    expect(fromA.length).toBeGreaterThan(0);
    crash(a);
    const events: string[] = [];
    b.on('peer-away', () => events.push('away'));
    b.on('peer-leave', (_p, r) => events.push(`leave:${r}`));
    for (let t = 0; t < 70; t++) {
      for (const f of fromA.slice(-5)) tap.send(b.peerId, f);
      await w.run(1000);
    }
    expect(events).toEqual(['away', 'leave:timeout']);
  });

  it('a DATA goodbye from an away peer never emits peer-back', async () => {
    const w = world({ media: { relay: { latency: 10 } } });
    const a = await w.join({ awayMs: 1000 });
    const b = await w.join();
    await w.run(500);
    const events: string[] = [];
    a.on('peer-away', () => events.push('away'));
    a.on('peer-back', () => events.push('back'));
    a.on('peer-leave', (_, reason) => events.push(`leave:${reason}`));
    w.net.freeze('relay', b.peerId);
    await w.run(1500);
    w.net.freeze('relay', b.peerId, false);
    await Promise.all([b.leave(), w.run(500)]);
    expect(events).toEqual(['away', 'leave:bye']);
  });

  it('remembers a goodbye that overtakes the initial hello and admits a new session', async () => {
    const w = world({ media: { relay: { latency: 100 } } });
    const a = await w.join();
    const b = await w.join();
    const joins: string[] = [];
    a.on('peer-join', (p) => joins.push(p.id));
    w.net.set('relay', { latency: 1 });
    await Promise.all([b.leave(), w.run(500)]);
    expect(joins).toEqual([]);
    await w.join({ identity: b.identity });
    await w.run(500);
    expect(joins).toEqual([b.peerId]);
  });

  it('checks a different sid against the latest hello while linked and after departure', async () => {
    const w = world({ media: { relay: { latency: 1 } } });
    const a = await w.join();
    const id = Identity.generate();
    const path = w.net.attach('relay', id.peerId);
    const t = w.clock.now();
    const send = (sid: string, at: number, bye = false) => {
      path.send(a.peerId, encodeHello(id, a.secrets, { sid, at, to: null, app: a.app, hints: {}, meta: { at }, bye }));
    };
    const sid = '1111111111111111';
    const old = '2222222222222222';
    send(sid, t);
    send(sid, t + 20);
    send(old, t + 10);
    await w.run(50);
    expect(a.getPeer(id.peerId)?.meta).toEqual({ at: t + 20 });
    send(sid, t + 40, true);
    send(old, t + 30);
    await w.run(50);
    expect(a.getPeer(id.peerId)).toBeNull();
    send('3333333333333333', t + 100);
    send('4444444444444444', t + 110, true); // the next page already left
    send('3333333333333333', t + 105);
    await w.run(50);
    expect(a.getPeer(id.peerId)).toBeNull();
  });

  it('a hello arriving after the goodbye does not bring the peer back', async () => {
    const w = world({ media: { relay: { latency: 50 } } });
    const tap = w.net.attach('relay', Identity.generate().peerId);
    const hellos: Uint8Array[] = [];
    tap.events.on('frame', (f) => f[0] === 1 && hellos.push(f));
    const a = await w.join();
    const b = await w.join();
    await w.run(3000);
    const joins: string[] = [];
    a.on('peer-join', (p) => joins.push(p.id));
    await Promise.all([b.leave(), w.run(500)]);
    expect(a.getPeers()).toHaveLength(0);
    for (const f of hellos) tap.send(a.peerId, f);
    await w.run(1000);
    expect(joins).toEqual([]);
  });

  it('a newer hello after an asymmetric timeout resumes reliable delivery in both directions', async () => {
    const w = world();
    const a = await w.join({ leaveMs: 20_000 });
    const b = await w.join();
    const gotA = collect(a);
    const gotB = collect(b);
    await w.run(3000);
    a.send(b.peerId, 'before A');
    b.send(a.peerId, 'before B');
    await w.run(500);
    expect(a.delivered(b.peerId)).toBe(true);
    expect(b.delivered(a.peerId)).toBe(true);
    const events: string[] = [];
    a.on('peer-leave', () => events.push('leave'));
    a.on('peer-join', () => events.push('join'));
    w.net.freeze('direct', b.peerId);
    w.net.freeze('relay', b.peerId);
    a.send(b.peerId, 'in flight');
    await w.run(25_000);
    expect(a.send(b.peerId, 'gone')).toBe(false);
    expect(b.getPeer(a.peerId)).not.toBeNull();
    w.net.freeze('direct', b.peerId, false);
    w.net.freeze('relay', b.peerId, false);
    await w.run(25_000);
    expect(events).toEqual(['leave', 'join']);
    a.send(b.peerId, 'after A');
    b.send(a.peerId, 'after B');
    await w.run(1000);
    expect(gotA).toEqual(['before B', 'after B']);
    expect(gotB).toEqual(['before A', 'in flight', 'after A']);
    expect(a.delivered(b.peerId)).toBe(true);
    expect(b.delivered(a.peerId)).toBe(true);
  });

  it('ignores stale hellos and DATA while suspended and keeps replay counters on resume', async () => {
    const w = world({ media: { relay: { latency: 1 } } });
    const a = await w.join({ leaveMs: 1000, awayMs: 500 });
    const b = await w.join();
    const got = collect(a);
    await w.run(100);
    const frames: Uint8Array[] = [];
    const stop = w.net.observe('relay', (frame, from) => {
      if (from === b.peerId) frames.push(frame);
    });
    b.setMeta({ name: 'Bob' });
    b.send(a.peerId, 'once', { reliable: false });
    stop();
    await w.run(1200);
    expect(a.getPeers()).toEqual([]);
    const tap = w.net.attach('relay', Identity.generate().peerId);
    for (const f of frames) tap.send(a.peerId, f);
    await w.run(50);
    expect(a.getPeers()).toEqual([]);
    b.setMeta({ name: 'Back' });
    await w.run(100);
    expect(a.getPeer(b.peerId)?.meta).toEqual({ name: 'Back' });
    crash(b);
    await w.run(300);
    for (const f of frames) tap.send(a.peerId, f);
    await w.run(250);
    expect(got).toEqual(['once']);
    expect(a.getPeer(b.peerId)?.state).toBe('away');
  });

  it('stops suspended links on eviction, new session, goodbye and close', async () => {
    const w = world({ media: { relay: { latency: 1 } } });
    const a = await w.join({ leaveMs: 500, maxPeers: 2 });
    const suspended = (a as unknown as { suspended: Map<string, { link: { stopped: boolean } }> }).suspended;
    const ids = [Identity.generate(), Identity.generate(), Identity.generate()];
    const paths = ids.map((id) => w.net.attach('relay', id.peerId));
    const announce = (i: number, sid: string, bye = false) => {
      const body = { sid, at: w.clock.now(), to: null, app: a.app, hints: {}, meta: {}, bye };
      paths[i].send(a.peerId, encodeHello(ids[i], a.secrets, body));
    };
    const sid = '1111111111111111';
    const links = [];
    for (const i of [0, 1, 2]) {
      announce(i, sid);
      await w.run(700);
      links.push(suspended.get(ids[i].peerId)!.link);
    }
    expect(suspended.size).toBe(2);
    expect(links.map((link) => link.stopped)).toEqual([true, false, false]);
    announce(1, '2222222222222222');
    announce(2, sid, true);
    await w.run(700);
    expect(links.every((link) => link.stopped)).toBe(true);
    expect(suspended.size).toBe(1);
    const last = suspended.get(ids[1].peerId)!.link;
    await Promise.all([a.leave(), w.run(500)]);
    expect(suspended.size).toBe(0);
    expect(last.stopped).toBe(true);
  });

  it('frames from unknown senders are ignored without key agreement', async () => {
    const w = world({ media: { relay: { latency: 10 } } });
    const a = await w.join();
    await w.run(1000);
    const { encodeData, PairKeys } = await import('../../src/room/frames.js');
    const tap = w.net.attach('relay', Identity.generate().peerId);
    const before = (a.identity as unknown as { pairCache: Map<string, unknown> }).pairCache.size;
    for (let i = 0; i < 50; i++) {
      const x = Identity.generate();
      tap.send(a.peerId, encodeData(new PairKeys(x, a.secrets), x.peerId, a.peerId, new Uint8Array(30)));
    }
    await w.run(500);
    expect((a.identity as unknown as { pairCache: Map<string, unknown> }).pairCache.size).toBe(before);
  });
});
