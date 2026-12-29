import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Link, type LinkOptions } from '../../src/room/link.js';
import { decodeSegment, FLAG_FIRST, FLAG_LAST, SegType } from '../../src/room/segments.js';
import { ManualClock } from '../../src/util/timers.js';
import { seededRandom } from '../../src/testing/memory-network.js';

interface Chan {
  name: string;
  direct: boolean;
  latency: number;
  jitter: number;
  loss: number;
  dup: number;
  alive: boolean;
  /** delivers nothing but still counts as reachable (silent death) */
  silent: boolean;
  dataSegments: number;
  frames: number;
}

function harness(chans: Partial<Chan>[], seed = 1, opts: LinkOptions = {}, optsB = opts) {
  const clock = new ManualClock(0);
  const rnd = seededRandom(seed);
  const paths: Chan[] = chans.map((c, i) => ({
    name: c.name ?? `p${i}`,
    direct: false,
    latency: 20,
    jitter: 0,
    loss: 0,
    dup: 0,
    alive: true,
    silent: false,
    dataSegments: 0,
    frames: 0,
    ...c,
  }));
  const got: { a: unknown[]; b: unknown[] } = { a: [], b: [] };
  const byes = { a: 0, b: 0 };
  const links: { a?: Link; b?: Link } = {};
  const make = (me: 'a' | 'b', other: 'a' | 'b') =>
    new Link(me === 'a' ? 'aaaaaaaaaaaaaaaa' : 'bbbbbbbbbbbbbbbb', other === 'a' ? 'aaaaaaaaaaaaaaaa' : 'bbbbbbbbbbbbbbbb', {
      paths: () => paths.filter((p) => p.alive).map((p) => ({ name: p.name, direct: p.direct })),
      send: (name, seg) => {
        const p = paths.find((x) => x.name === name)!;
        if (!p.alive) return false;
        p.frames++;
        if (decodeSegment(seg)?.t === SegType.Data) p.dataSegments++;
        if (p.silent || rnd() < p.loss) return true;
        const copies = rnd() < p.dup ? 2 : 1;
        for (let i = 0; i < copies; i++) {
          const copy = seg.slice();
          clock.setTimeout(() => {
            if (p.alive && !p.silent) links[other]!.receive(name, copy);
          }, p.latency + rnd() * p.jitter);
        }
        return true;
      },
      deliver: (v) => got[me].push(v),
      staleTarget: () => {},
      bye: () => byes[me]++,
    }, clock, me === 'a' ? opts : optsB);
  links.a = make('a', 'b');
  links.b = make('b', 'a');
  const ticker = clock.setInterval(() => {
    links.a!.tick();
    links.b!.tick();
  }, 100);
  return { clock, a: links.a, b: links.b, got, paths, byes, stop: () => clock.clearInterval(ticker) };
}

describe('link', () => {
  it.each([-1, 0, 0.5, NaN])('rejects invalid segmentBytes %s before accepting messages', (segmentBytes) => {
    expect(() => harness([{}], 1, { segmentBytes })).toThrow(/segmentBytes/);
  });

  it('never retains an unbounded run of zero-byte fragments or advances the receive sequence for them', () => {
    const h = harness([{ direct: true }]);
    h.clock.advance(10);
    for (let seq = 1; seq <= 8; seq++) {
      h.b.receive('p0', { t: SegType.Data, fs: h.a.mySid, ts: h.b.mySid, seq, ack: 0, flags: seq === 1 ? FLAG_FIRST : 0, payload: new Uint8Array() });
    }
    expect(h.b.lastHeard).toBe(0);
    h.a.send('first');
    h.clock.advance(100);
    expect(h.got.b).toEqual(['first']);
  });

  it('delivers in order over one path', () => {
    const h = harness([{ direct: true }]);
    h.a.pathUp('p0');
    h.b.pathUp('p0');
    for (let i = 0; i < 20; i++) h.a.send({ i });
    h.clock.advance(1000);
    expect(h.got.b).toEqual(Array.from({ length: 20 }, (_, i) => ({ i })));
    expect(h.a.idle).toBe(true);
  });

  it('treats transmissions and ping timestamps at clock zero as real', () => {
    const h = harness([{ direct: true }]);
    h.a.pathUp('p0');
    h.a.send(1);
    h.a.send(2);
    h.clock.advance(80);
    expect(h.a.rttOf('p0')).toBe(40);
    expect(h.paths[0].dataSegments).toBe(2);
    expect(h.a.idle).toBe(true);
  });

  it('reports a direct-path hole at maturity even when no more data arrives', () => {
    const h = harness([{ direct: true, latency: 5 }]);
    h.a.pathUp('p0');
    h.clock.advance(20);
    h.paths[0].silent = true;
    h.a.send(1);
    h.paths[0].silent = false;
    h.a.send(2);
    h.clock.advance(140);
    expect(h.got.b).toEqual([]);
    h.clock.advance(60); // after holeMs, before minRtoMs
    expect(h.got.b).toEqual([1, 2]);
    expect(h.a.stats.retransmits).toBe(1);
    expect(h.a.idle).toBe(true);
  });

  it('cancels the pending hole report when the missing segment arrives first', () => {
    const h = harness([{ direct: true, latency: 60 }]);
    h.stop();
    h.a.send(1);
    h.paths[0].latency = 0;
    h.a.send(2);
    h.clock.advance(30); // the initial ACK has left; the hole has not matured
    expect(h.a.idle).toBe(false);
    h.clock.advance(60);
    expect(h.got.b).toEqual([1, 2]);
    expect(h.a.idle).toBe(true);
    expect(h.clock.pending).toBe(0);
  });

  it('fast retransmits holes seen at clock zero without treating repeated SACKs as liveness', () => {
    const h = harness([{ latency: 0 }]);
    h.paths[0].silent = true;
    h.a.send(1);
    h.paths[0].silent = false;
    h.a.send(2);
    h.clock.advance(200); // relay ack delay exceeds holeMs
    expect(h.a.stats.retransmits).toBe(1);
    expect(h.got.b).toEqual([1, 2]);
    h.b.stop();
    const sack = { t: SegType.Ack as const, fs: h.b.mySid, ts: h.a.mySid, ack: 0, missing: [1] };
    for (let i = 0; i < 3; i++) {
      h.clock.advance(200);
      h.a.receive('p0', sack);
      expect(h.a.lastHeard).toBe(0);
    }
    expect(h.a.stats.retransmits).toBe(1);
    h.clock.advance(100);
    h.a.receive('p0', { ...sack, ack: 2, missing: [] });
    expect(h.a.lastHeard).toBe(h.clock.now());
    expect(h.a.idle).toBe(true);
  });

  it('uses the relay when the otherwise healthy direct path refuses to queue data', () => {
    const clock = new ManualClock(0);
    const attempts: string[] = [];
    const link = new Link('aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', {
      paths: () => [{ name: 'direct', direct: true }, { name: 'relay', direct: false }],
      send: (path, bytes) => {
        if (decodeSegment(bytes)?.t === SegType.Data) attempts.push(path);
        return path === 'relay';
      },
      deliver: () => {}, staleTarget: () => {}, bye: () => {},
    }, clock);
    link.pathUp('direct');
    link.send('queued');
    expect(attempts).toEqual(['direct', 'relay']);
  });

  it('does not count a refused send as in flight or retire it on an impossible ACK', () => {
    const clock = new ManualClock(0);
    let writable = false;
    const sent: number[] = [];
    const link = new Link('aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb', {
      paths: () => [{ name: 'relay', direct: false }],
      send: (_, bytes) => {
        const seg = decodeSegment(bytes);
        if (writable && seg?.t === SegType.Data) sent.push(seg.seq);
        return writable;
      },
      deliver: () => {}, staleTarget: () => {}, bye: () => {},
    }, clock);
    expect(link.send('queued')).toBe(true);
    clock.advance(10);
    link.receive('relay', { t: SegType.Ack, fs: link.peerSid, ts: link.mySid, ack: 1, missing: [] });
    expect(link.queued).toBe(1);
    expect(link.lastHeard).toBe(0);
    writable = true;
    link.tick();
    expect(sent).toEqual([1]);
  });

  it('ignores acknowledgements beyond the sent window, including piggybacked ones', () => {
    const h = harness([{ silent: true }], 1, { windowRelay: 1 });
    h.a.send(1);
    h.a.send(2);
    h.clock.advance(100);
    const header = { fs: h.b.mySid, ts: h.a.mySid, ack: 2 };
    h.a.receive('p0', { ...header, t: SegType.Ack, missing: [] });
    expect(h.a.lastHeard).toBe(0);
    h.a.receive('p0', { ...header, t: SegType.Data, seq: 1, flags: FLAG_FIRST | FLAG_LAST, payload: new Uint8Array([49]) });
    expect(h.got.a).toEqual([1]);
    expect(h.a.queued).toBe(2);
    h.clock.advance(100);
    h.a.receive('p0', { ...header, t: SegType.Ack, ack: 1, missing: [] });
    expect(h.a.queued).toBe(1);
    expect(h.a.lastHeard).toBe(h.clock.now());
  });

  it('cancels a delayed ACK when its path goes down without losing sequence state', () => {
    const h = harness([{ latency: 0 }]);
    h.stop();
    h.a.send('first');
    h.clock.advance(0);
    expect(h.clock.pending).toBe(1);
    h.b.pathDown('p0');
    expect(h.clock.pending).toBe(0);
    h.clock.advance(300);
    h.b.pathUp('p0');
    h.a.pathUp('p0');
    h.clock.advance(300);
    expect(h.a.idle).toBe(true);
    expect(h.got.b).toEqual(['first']);
  });

  it('delivers exactly once, in order, under loss, duplication and reordering', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1e6 }), fc.integer({ min: 1, max: 60 }), fc.double({ min: 0, max: 0.4, noNaN: true }), (seed, n, loss) => {
        const h = harness(
          [
            { name: 'd', direct: true, latency: 15, jitter: 40, loss, dup: 0.1 },
            { name: 'r1', latency: 120, jitter: 200, loss, dup: 0.2 },
            { name: 'r2', latency: 200, jitter: 300, loss, dup: 0.2 },
          ],
          seed,
        );
        for (const p of ['d', 'r1', 'r2']) {
          h.a.pathUp(p);
          h.b.pathUp(p);
        }
        const sent: number[] = [];
        for (let i = 0; i < n; i++) {
          h.clock.advance(Math.floor(seededRandom(seed + i)() * 50));
          h.a.send(i);
          h.b.send('b' + i);
          sent.push(i);
        }
        h.clock.advance(60_000);
        expect(h.got.b).toEqual(sent);
        expect(h.got.a).toEqual(sent.map((i) => 'b' + i));
      }),
      { numRuns: Number(process.env.FUZZ_RUNS ?? 40) },
    );
  });

  it('uses only the direct path while it is healthy', () => {
    const h = harness([
      { name: 'd', direct: true },
      { name: 'r', latency: 150 },
    ]);
    for (const l of [h.a, h.b]) {
      l.pathUp('d');
      l.pathUp('r');
    }
    h.clock.advance(500);
    for (let i = 0; i < 50; i++) {
      h.a.send({ i });
      h.clock.advance(100);
    }
    h.clock.advance(2000);
    expect(h.got.b).toHaveLength(50);
    expect(h.paths[1].dataSegments).toBe(0);
    expect(h.a.route()).toBe('direct');
  });

  it('moves to relays within about one timeout when the direct path dies silently', () => {
    const h = harness([
      { name: 'd', direct: true, latency: 10 },
      { name: 'r', latency: 150 },
    ]);
    for (const l of [h.a, h.b]) {
      l.pathUp('d');
      l.pathUp('r');
    }
    h.clock.advance(1000);
    h.a.send('before');
    h.clock.advance(200);
    h.paths[0].silent = true;
    h.a.send('after');
    const sentAt = h.clock.now();
    while (h.got.b.length < 2 && h.clock.now() - sentAt < 10_000) h.clock.advance(10);
    expect(h.got.b).toEqual(['before', 'after']);
    expect(h.clock.now() - sentAt).toBeLessThan(1500);
    // and the following messages go straight to the relay
    h.a.send('next');
    h.clock.advance(400);
    expect(h.got.b).toEqual(['before', 'after', 'next']);
    expect(h.a.route()).toBe('relay');
  });

  it('comes back to the direct path when it speaks again', () => {
    const h = harness([
      { name: 'd', direct: true, latency: 10 },
      { name: 'r', latency: 150 },
    ]);
    for (const l of [h.a, h.b]) {
      l.pathUp('d');
      l.pathUp('r');
    }
    h.clock.advance(500);
    h.paths[0].silent = true;
    h.a.send('x');
    h.clock.advance(6000);
    expect(h.a.route()).toBe('relay');
    h.paths[0].silent = false;
    h.clock.advance(3000);
    expect(h.a.route()).toBe('direct');
  });

  it('carries a large message over a small-frame relay, compressed and fragmented', () => {
    const h = harness([{ name: 'nostr', latency: 100, jitter: 150, loss: 0.1 }], 7, { segmentBytes: 2281 });
    h.a.pathUp('nostr');
    h.b.pathUp('nostr');
    const level = { cells: Array.from({ length: 20_000 }, (_, i) => ({ i, v: i % 7, tag: 'cell' })) };
    expect(JSON.stringify(level).length).toBeGreaterThan(300_000);
    expect(h.a.send(level)).toBe(true);
    h.clock.advance(120_000);
    expect(h.got.b).toEqual([level]);
    // compression kept it to far fewer segments than the raw size needs
    expect(h.paths[0].dataSegments).toBeLessThan(Math.ceil(JSON.stringify(level).length / 2281));
  });

  it('accepts direct-size segments even when the receiver also uses a 2400-byte relay', () => {
    const h = harness([{ direct: true }], 1, { segmentBytes: 15_881, compressAbove: Infinity }, { segmentBytes: 2281 });
    h.a.pathUp('p0');
    h.b.pathUp('p0');
    const reliable = 'r'.repeat(20_000);
    const unreliable = 'u'.repeat(15_000);
    expect(h.a.send(reliable)).toBe(true);
    expect(h.a.send(unreliable, false)).toBe(true);
    h.clock.advance(500);
    expect(h.got.b).toEqual([reliable, unreliable]);
    expect(h.a.idle).toBe(true);
  });

  it('ignores orphan continuations, including after a session reset, and recovers at FIRST', () => {
    const h = harness([{ direct: true }]);
    const seg = { t: SegType.Data as const, fs: h.a.mySid, ts: h.b.mySid, ack: 0, payload: new Uint8Array([49]) };
    h.b.receive('p0', { ...seg, seq: 1, flags: FLAG_LAST });
    h.b.receive('p0', { ...seg, seq: 2, flags: FLAG_FIRST });
    const fs = 'cccccccccccccccc';
    h.b.reset(fs);
    h.b.receive('p0', { ...seg, fs, seq: 1, flags: FLAG_LAST });
    h.b.receive('p0', { ...seg, fs, seq: 2, flags: FLAG_FIRST | FLAG_LAST });
    expect(h.got.b).toEqual([1]);
  });

  it('rejects oversized inbound segments before updating counters or liveness', () => {
    const h = harness([{ direct: true }]);
    h.clock.advance(10);
    const header = { fs: h.a.mySid, ts: h.b.mySid, payload: new Uint8Array(16_385) };
    h.b.receive('p0', { ...header, t: SegType.Data, seq: 1, ack: 0, flags: FLAG_FIRST | FLAG_LAST });
    h.b.receive('p0', { ...header, t: SegType.Unreliable, n: 1 });
    expect(h.b.lastHeard).toBe(0);
    h.a.send('first');
    h.a.send('cursor', false);
    h.clock.advance(100);
    expect(h.got.b).toEqual(['first', 'cursor']);
  });

  it('keeps relay bursts inside the send window', () => {
    const h = harness([{ name: 'r', latency: 300 }], 3, { segmentBytes: 200, windowRelay: 8, compressAbove: 1e9 });
    h.a.pathUp('r');
    h.b.pathUp('r');
    h.a.send('x'.repeat(200 * 40));
    h.clock.advance(1);
    expect(h.paths[0].dataSegments).toBe(8);
    h.clock.advance(30_000);
    expect(h.got.b).toEqual(['x'.repeat(200 * 40)]);
  });

  it('never retransmits everything at once after a timeout (congestion window)', () => {
    const h = harness([{ name: 'r', latency: 200 }], 5, { windowRelay: 24 });
    h.a.pathUp('r');
    h.b.pathUp('r');
    h.clock.advance(500);
    h.paths[0].silent = true;
    for (let i = 0; i < 100; i++) h.a.send(i);
    h.clock.advance(1);
    let last = h.paths[0].dataSegments;
    let worst = 0;
    for (let t = 0; t < 400; t++) {
      h.clock.advance(100);
      worst = Math.max(worst, h.paths[0].dataSegments - last);
      last = h.paths[0].dataSegments;
      if (t === 100) h.paths[0].silent = false;
    }
    expect(worst).toBeLessThanOrEqual(24);
    expect(h.got.b).toEqual(Array.from({ length: 100 }, (_, i) => i));
  });

  it('sends unreliable messages once on the best path', () => {
    const h = harness([{ name: 'd', direct: true, loss: 1 }]);
    h.a.pathUp('d');
    h.b.pathUp('d');
    h.a.send({ cursor: 1 }, false);
    h.clock.advance(5000);
    expect(h.got.b).toEqual([]);
    h.paths[0].loss = 0;
    h.a.send({ cursor: 2 }, false);
    h.clock.advance(100);
    expect(h.got.b).toEqual([{ cursor: 2 }]);
  });

  it('refuses oversized unreliable messages instead of promoting them to reliable', () => {
    const h = harness([{ direct: true }], 1, { segmentBytes: 64 });
    // Unreliable has five more payload bytes than data; two are JSON quotes.
    expect(h.a.send('x'.repeat(67), false)).toBe(true);
    expect(h.a.send('x'.repeat(68), false)).toBe(false);
    expect(h.a.idle).toBe(true);
    h.clock.advance(100);
    expect(h.got.b).toEqual(['x'.repeat(67)]);
  });

  it('refuses when the queue is full instead of dropping silently', () => {
    const h = harness([{ name: 'r', alive: true, silent: true }], 1, { maxQueued: 10, segmentBytes: 100, compressAbove: 1e9 });
    h.a.pathUp('r');
    expect(h.a.send('y'.repeat(800))).toBe(true);
    expect(h.a.send('y'.repeat(300))).toBe(false);
  });

  it('says goodbye', () => {
    const h = harness([{ name: 'd', direct: true }]);
    h.a.pathUp('d');
    h.b.pathUp('d');
    h.clock.advance(100);
    const heard = h.b.lastHeard;
    h.a.bye();
    h.clock.advance(100);
    expect(h.byes.b).toBe(1);
    expect(h.b.lastHeard).toBe(heard);
  });

  it('ignores segments from another session of the peer', () => {
    const h = harness([{ name: 'd', direct: true }]);
    h.a.pathUp('d');
    h.b.pathUp('d');
    h.b.reset('cccccccccccccccc');
    h.a.send('lost');
    h.clock.advance(1000);
    expect(h.got.b).toEqual([]);
  });
});
