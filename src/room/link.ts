/**
 * Reliability towards one remote peer session, over every path that can reach it.
 *
 * Every path is used at once, in the way that works best right now:
 *   - the direct path alone while it is healthy (traffic within `directStaleMs`, not suspected);
 *   - otherwise every reachable relay at once (the receiver keeps the first copy).
 *
 * Messages are JSON values, deflated above `compressAbove` bytes, cut into segments that fit the
 * smallest frame of any path, and numbered. The receiver delivers strictly in order without
 * duplicates and acknowledges cumulatively (delayed, so acks batch), reporting holes that lasted a
 * while (SACK). Anything unacknowledged after one RTO is sent again on ALL reachable paths, so a
 * direct channel that dies silently costs one timeout, not a reconnect. A path that becomes reachable
 * immediately carries everything still unacknowledged. A send window keeps bursts off the relays.
 *
 * Ported from influence-web `multipath.ts` (MpPeer), generalised to named paths, fragmentation,
 * compression and flow control.
 */
import { deflate, inflate } from '../crypto/compress.js';
import { fromUtf8, utf8 } from '../util/bytes.js';
import { netlog } from '../util/log.js';
import type { Clock } from '../util/timers.js';
import {
  ANY_SID,
  DATA_SEG_HEADER,
  decodeSegment,
  encodeSegment,
  FLAG_DEFLATED,
  FLAG_FIRST,
  FLAG_LAST,
  MAX_MISSING,
  pathCode,
  SEG_HEADER,
  SegType,
  type Segment,
} from './segments.js';

export interface LinkPath {
  name: string;
  direct: boolean;
}

export interface LinkIO {
  /** paths that can reach the peer right now */
  paths(): LinkPath[];
  /** send one encoded segment on a path */
  send(path: string, segment: Uint8Array): boolean;
  deliver(value: unknown, reliable: boolean): void;
  /** the peer still addresses an older session of ours (it needs our new hello) */
  staleTarget(path: string): void;
  /** the peer said goodbye */
  bye(): void;
  /** the send queue is full: the message was refused */
  overflow?(): void;
}

export interface LinkOptions {
  directPingMs?: number;
  /** ping interval on relays while they carry the traffic */
  relayPingMs?: number;
  /** ping interval on relays while the direct path is healthy */
  idlePingMs?: number;
  directStaleMs?: number;
  ackDelayMs?: number;
  relayAckDelayMs?: number;
  minRtoMs?: number;
  minRelayRtoMs?: number;
  maxRtoMs?: number;
  holeMs?: number;
  /** payload bytes per data segment (the room derives it from the smallest path frame) */
  segmentBytes?: number;
  maxMessageBytes?: number;
  /** segments queued or in flight before `send` refuses */
  maxQueued?: number;
  /** segments in flight while the direct path carries the traffic */
  windowDirect?: number;
  /** segments in flight while relays carry it */
  windowRelay?: number;
  compressAbove?: number;
  label?: string;
}

const DEFAULTS: Required<Omit<LinkOptions, 'label'>> = {
  directPingMs: 2000,
  relayPingMs: 4000,
  idlePingMs: 30_000,
  directStaleMs: 5000,
  ackDelayMs: 20,
  relayAckDelayMs: 200,
  minRtoMs: 250,
  minRelayRtoMs: 700,
  maxRtoMs: 4000,
  holeMs: 150,
  segmentBytes: 1200,
  maxMessageBytes: 1 << 20,
  maxQueued: 4000,
  windowDirect: 256,
  windowRelay: 24,
  compressAbove: 1024,
};

// Room derives outbound sizes from its own paths, capped at a 16 KiB frame. Our peer
// may not use our smallest path, so inbound payloads need an independent ceiling.
const MAX_SEGMENT_BYTES = 16_384;

/** Validate at room creation as well as for callers constructing a Link directly. */
export function checkedSegmentBytes(size: number, limit = MAX_SEGMENT_BYTES): number {
  if (!Number.isSafeInteger(size) || size < 1) throw new RangeError('hostless: segmentBytes must be a positive integer');
  return Math.min(size, limit);
}

interface Pending {
  flags: number;
  payload: Uint8Array;
  /** first transmission time, null: not sent yet (outside the window) */
  first: number | null;
  /** retransmit at most once per cumulative ACK in response to a reported hole */
  lastSackAck?: number;
  last: number;
  tries: number;
  paths: string[];
}

export type DeliveryResult = 'acked' | 'refused' | 'timeout' | 'aborted' | 'disconnected' | 'closed';

export interface DeliveryOptions {
  /** Stop waiting after this many milliseconds (default 15 seconds). */
  timeoutMs?: number;
  /** Cancel the wait, not transmission of an already queued message. */
  signal?: AbortSignal;
}

export interface LinkStats {
  sentMessages: number;
  sentSegments: number;
  retransmits: number;
  receivedMessages: number;
  duplicates: number;
}

export class Link {
  private o: Required<Omit<LinkOptions, 'label'>>;
  private label: string;
  private txSeq = 0;
  private unacked = new Map<number, Pending>();
  /** At most one receipt per final segment, never per retry. */
  private receipts = new Map<number, (result: DeliveryResult) => void>();
  private rxNext = 1;
  private rxBuf = new Map<number, { flags: number; payload: Uint8Array }>();
  private rxParts: Uint8Array[] = [];
  private rxPartBytes = 0;
  private rxDeflated = false;
  private holeSince: number | null = null;
  private ackDue = new Set<string>();
  private ackTimer: unknown = null;
  private ackAt = Infinity;
  private rtts = new Map<string, number>();
  private lastRx = new Map<string, number>();
  private openedAt = new Map<string, number>();
  private lastPing = new Map<string, number>();
  private srtt: number | null = null;
  private rttvar = 0;
  private directSuspectAt: number | null = null;
  private staleNoticeAt = -Infinity;
  /** replay protection for liveness: what counts as news from the peer */
  private peerAckMax = 0;
  private peerPingT0 = new Map<string, number>();
  private pongT0 = new Map<string, number>();
  private unrelOut = 0;
  private unrelIn = 0;
  /** congestion window (segments in flight), AIMD: halved... down to 2 on a timeout, grows with acks */
  private cwnd: number;
  private ssthresh: number;
  private lastCut = -Infinity;
  stopped = false;
  /** last time fresh evidence arrived from the peer */
  lastHeard: number;
  readonly stats: LinkStats = { sentMessages: 0, sentSegments: 0, retransmits: 0, receivedMessages: 0, duplicates: 0 };

  constructor(
    readonly mySid: string,
    public peerSid: string,
    private io: LinkIO,
    private clock: Clock,
    opts: LinkOptions = {},
  ) {
    this.o = { ...DEFAULTS, ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined)) } as typeof this.o;
    this.o.segmentBytes = checkedSegmentBytes(this.o.segmentBytes);
    this.label = opts.label ?? peerSid;
    this.lastHeard = clock.now();
    this.cwnd = Math.min(8, this.o.windowRelay);
    this.ssthresh = this.o.windowDirect;
  }

  // ---------------------------------------------------------------- path choice

  private directHealthy(now: number, open: LinkPath[]): LinkPath | null {
    for (const p of open) {
      if (!p.direct) continue;
      const rx = this.lastRx.get(p.name) ?? 0;
      if (this.directSuspectAt !== null && rx <= this.directSuspectAt) continue;
      const since = Math.max(rx, this.openedAt.get(p.name) ?? 0);
      if (now - since < this.o.directStaleMs) return p;
    }
    return null;
  }

  /** where new traffic goes now */
  best(now = this.clock.now()): string[] {
    const open = this.io.paths();
    const direct = this.directHealthy(now, open);
    if (direct) return [direct.name];
    const relays = open.filter((p) => !p.direct).map((p) => p.name);
    return relays.length ? relays : open.map((p) => p.name);
  }

  /** 'direct' | 'relay' | null (nothing reaches the peer) */
  route(): 'direct' | 'relay' | null {
    const now = this.clock.now();
    const open = this.io.paths();
    if (!open.length) return null;
    return this.directHealthy(now, open) ? 'direct' : open.some((p) => !p.direct) ? 'relay' : 'direct';
  }

  rttOf(path: string): number | null {
    return this.rtts.get(path) ?? null;
  }

  /** round trip on the path(s) in use */
  rtt(): number | null {
    let best: number | null = null;
    for (const name of this.best()) {
      const v = this.rtts.get(name);
      if (v !== undefined && (best === null || v < best)) best = v;
    }
    return best ?? (this.srtt === null ? null : Math.round(this.srtt));
  }

  get queued(): number {
    return this.unacked.size;
  }

  /** every queued message has been acknowledged */
  get idle(): boolean {
    return this.unacked.size === 0;
  }

  // ---------------------------------------------------------------- path events

  pathUp(path: string): void {
    if (this.stopped) return;
    this.openedAt.set(path, this.clock.now());
    this.lastPing.delete(path);
    // ping at once: measures the path and proves it to the peer
    this.ping(path);
    // the new path carries what is still unacknowledged right away (seamless switch)
    const now = this.clock.now();
    for (const [seq, p] of this.unacked) {
      if (p.first === null) continue;
      this.transmit(path, seq, p);
      p.last = now;
    }
  }

  pathDown(path: string): void {
    this.openedAt.delete(path);
    this.lastRx.delete(path);
    this.rtts.delete(path);
    this.lastPing.delete(path);
    this.ackDue.delete(path);
    if (!this.ackDue.size) this.cancelAck();
  }

  // ---------------------------------------------------------------- sending

  /** Queue a message. false: refused (stopped, too large, or the queue is full). */
  send(value: unknown, reliable = true): boolean {
    return this.enqueue(value, reliable);
  }

  /** Wait for a cumulative transport ACK, not application processing or durable storage. */
  async sendConfirmed(value: unknown, { timeoutMs = 15_000, signal }: DeliveryOptions = {}): Promise<DeliveryResult> {
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 0x7fffffff) throw new RangeError('hostless: invalid timeoutMs');
    if (signal?.aborted) return 'aborted';
    if (this.stopped) return 'disconnected';
    return new Promise<DeliveryResult>((resolve) => {
      const accepted = this.enqueue(value, true, (seq) => {
        const finish = (result: DeliveryResult) => {
          this.receipts.delete(seq);
          this.clock.clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          resolve(result);
        };
        const abort = () => finish('aborted');
        const timer = this.clock.setTimeout(() => finish('timeout'), timeoutMs);
        this.receipts.set(seq, finish);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
      if (!accepted) resolve('refused');
    });
  }

  private enqueue(value: unknown, reliable: boolean, onQueued?: (seq: number) => void): boolean {
    if (this.stopped) return false;
    let bytes: Uint8Array;
    try {
      bytes = utf8(JSON.stringify(value) ?? 'null');
    } catch {
      return false;
    }
    if (bytes.length > this.o.maxMessageBytes) return false;
    if (!reliable) {
      if (bytes.length > Math.min(MAX_SEGMENT_BYTES, this.o.segmentBytes + DATA_SEG_HEADER - SEG_HEADER - 4)) return false;
      const seg = encodeSegment({ t: SegType.Unreliable, fs: this.mySid, ts: this.peerSid, n: ++this.unrelOut, payload: bytes });
      let ok = false;
      for (const path of this.best()) ok = this.io.send(path, seg) || ok;
      return ok;
    }
    let flags = 0;
    if (bytes.length > this.o.compressAbove) {
      const packed = deflate(bytes);
      if (packed.length < bytes.length * 0.9) {
        bytes = packed;
        flags = FLAG_DEFLATED;
      }
    }
    const size = this.o.segmentBytes;
    const count = Math.max(1, Math.ceil(bytes.length / size));
    if (this.unacked.size + count > this.o.maxQueued) {
      netlog('link-overflow', { peer: this.label, queued: this.unacked.size, count });
      this.io.overflow?.();
      return false;
    }
    for (let i = 0; i < count; i++) {
      const part = bytes.subarray(i * size, Math.min(bytes.length, (i + 1) * size));
      const f = (i === 0 ? FLAG_FIRST | flags : 0) | (i === count - 1 ? FLAG_LAST : 0);
      this.unacked.set(++this.txSeq, { flags: f, payload: part, first: null, last: 0, tries: 0, paths: [] });
    }
    this.stats.sentMessages++;
    // Register before sending: a synchronous path may deliver the ACK during pump().
    onQueued?.(this.txSeq);
    this.pump();
    return true;
  }

  /** segments allowed in flight now: the congestion window, capped by the route's maximum */
  private window(): number {
    const cap = this.directHealthy(this.clock.now(), this.io.paths()) ? this.o.windowDirect : this.o.windowRelay;
    return Math.max(1, Math.min(cap, Math.floor(this.cwnd)));
  }

  /** a retransmission timeout: the path(s) are congested or lossy, send less */
  private congestion(now: number): void {
    // one cut per round trip at most
    if (now - this.lastCut < this.rto()) return;
    this.lastCut = now;
    const inFlight = this.inFlight();
    this.ssthresh = Math.max(2, Math.floor(Math.max(inFlight, this.cwnd) / 2));
    this.cwnd = 2;
    netlog('link-congestion', { peer: this.label, ssthresh: this.ssthresh });
  }

  private grow(acked: number): void {
    const cap = Math.max(this.o.windowDirect, this.o.windowRelay);
    if (this.cwnd < this.ssthresh) this.cwnd = Math.min(cap, this.cwnd + acked);
    else this.cwnd = Math.min(cap, this.cwnd + acked / this.cwnd);
  }

  private inFlight(): number {
    let n = 0;
    for (const p of this.unacked.values()) {
      if (p.first === null) break;
      n++;
    }
    return n;
  }

  /** send not-yet-sent segments that fit in the window */
  private pump(): void {
    if (!this.unacked.size) return;
    const now = this.clock.now();
    const lowest = this.unacked.keys().next().value as number;
    const limit = lowest + this.window();
    const paths = this.best(now);
    if (!paths.length) return;
    for (const [seq, p] of this.unacked) {
      if (seq >= limit) break;
      if (p.first !== null) continue;
      p.first = p.last = now;
      p.paths = paths.filter((path) => this.transmit(path, seq, p));
      if (!p.paths.length) {
        // A path may be up but unable to queue this frame. Try the remaining paths before waiting.
        for (const { name } of this.io.paths()) {
          if (!paths.includes(name) && this.transmit(name, seq, p)) p.paths.push(name);
        }
        if (!p.paths.length) {
          // Keep the sent prefix contiguous: a cumulative ACK must never cover an unsent segment.
          p.first = null;
          break;
        }
      }
      // A piggybacked ACK cannot report missing segments.
      if (!this.rxBuf.size) for (const path of p.paths) this.ackDue.delete(path);
    }
  }

  private transmit(path: string, seq: number, p: Pending): boolean {
    const seg = encodeSegment({ t: SegType.Data, fs: this.mySid, ts: this.peerSid, seq, ack: this.rxNext - 1, flags: p.flags, payload: p.payload });
    if (!this.io.send(path, seg)) return false;
    this.stats.sentSegments++;
    return true;
  }

  private ctl(path: string, seg: Segment): boolean {
    return this.io.send(path, encodeSegment(seg));
  }

  private ping(path: string): void {
    const now = this.clock.now();
    this.lastPing.set(path, now);
    this.ctl(path, { t: SegType.Ping, fs: this.mySid, ts: this.peerSid, t0: now, path: pathCode(path) });
  }

  private cancelAck(): void {
    if (this.ackTimer !== null) this.clock.clearTimeout(this.ackTimer);
    this.ackTimer = null;
    this.ackAt = Infinity;
  }

  private scheduleAck(delay: number): void {
    const at = this.clock.now() + delay;
    if (at >= this.ackAt) return;
    this.cancelAck();
    this.ackAt = at;
    this.ackTimer = this.clock.setTimeout(() => {
      this.ackTimer = null;
      this.ackAt = Infinity;
      if (!this.stopped && this.ackDue.size) this.sendAck();
    }, delay);
  }

  private sendAck(): void {
    const missing: number[] = [];
    const untilHole = this.holeSince === null ? 0 : this.holeSince + this.o.holeMs - this.clock.now();
    if (this.rxBuf.size && untilHole <= 0) {
      const top = Math.max(...this.rxBuf.keys());
      for (let s = this.rxNext; s < top && missing.length < MAX_MISSING; s++) if (!this.rxBuf.has(s)) missing.push(s);
    }
    const seg: Segment = { t: SegType.Ack, fs: this.mySid, ts: this.peerSid, ack: this.rxNext - 1, missing };
    const open = new Set(this.io.paths().map((p) => p.name));
    let sent = false;
    for (const path of this.ackDue) {
      if (open.delete(path) && this.ctl(path, seg)) sent = true;
    }
    // A reachable inbound path can refuse outgoing frames, even when it is our preferred path.
    if (!sent) for (const path of open) this.ctl(path, seg);
    // A burst may end before a direct path's gap is old enough for a SACK.
    if (untilHole > 0) this.scheduleAck(untilHole);
    else this.ackDue.clear();
  }

  bye(): void {
    for (const p of this.io.paths()) this.ctl(p.name, { t: SegType.Bye, fs: this.mySid, ts: this.peerSid });
  }

  // ---------------------------------------------------------------- receiving

  /** A decrypted segment from the peer arrived on `path`. */
  receive(path: string, raw: Uint8Array | Segment): void {
    if (this.stopped) return;
    const seg = raw instanceof Uint8Array ? decodeSegment(raw) : raw;
    if (!seg || seg.fs !== this.peerSid) return;
    const now = this.clock.now();
    if (seg.ts !== this.mySid && seg.ts !== ANY_SID) {
      // addressed to an earlier page of ours
      if (now - this.staleNoticeAt > 1000) {
        this.staleNoticeAt = now;
        this.io.staleTarget(path);
      }
      return;
    }
    // Only news counts as a sign of life: a frame replayed from a relay (anyone can copy one)
    // must not keep a vanished peer "connected", nor trigger replies.
    let fresh = false;
    const budget = Math.min(MAX_SEGMENT_BYTES, this.o.maxMessageBytes);
    switch (seg.t) {
      case SegType.Data:
        // JSON fragments are never empty. Empty parts could grow rxParts without using its byte budget.
        if (!seg.payload.length || seg.payload.length > budget) return;
        fresh = this.onAck(seg.ack, now) || (seg.seq >= this.rxNext && !this.rxBuf.has(seg.seq) && seg.seq <= this.rxNext + this.o.maxQueued);
        break;
      case SegType.Ack:
        // A missing list is useful feedback, but not proof that the peer is still here.
        fresh = this.onAck(seg.ack, now);
        break;
      case SegType.Ping:
        if (seg.t0 > (this.peerPingT0.get(path) ?? -1)) {
          this.peerPingT0.set(path, seg.t0);
          fresh = true;
        }
        break;
      case SegType.Pong:
        // answers one of our own recent pings
        if (seg.t0 > (this.pongT0.get(path) ?? -1) && seg.t0 <= now && now - seg.t0 < 60_000) {
          this.pongT0.set(path, seg.t0);
          fresh = true;
        }
        break;
      case SegType.Unreliable:
        if (seg.payload.length > budget) return;
        if (seg.n > this.unrelIn) {
          this.unrelIn = seg.n;
          fresh = true;
        }
        break;
      case SegType.Bye:
        this.io.bye();
        return;
    }
    if (fresh) {
      const quietFor = now - (this.lastRx.get(path) ?? now);
      this.lastRx.set(path, now);
      this.lastHeard = now;
      if (quietFor > 1000 && this.unacked.size) this.kick(path, now);
    }
    switch (seg.t) {
      case SegType.Data:
        this.onData(path, seg.seq, seg.flags, seg.payload, now);
        break;
      case SegType.Ack:
        if (seg.ack === this.peerAckMax && seg.missing.length) this.fastRetransmit(seg.missing, now);
        break;
      case SegType.Ping:
        if (fresh) this.ctl(path, { t: SegType.Pong, fs: this.mySid, ts: this.peerSid, t0: seg.t0, path: seg.path });
        break;
      case SegType.Pong: {
        if (!fresh) break;
        const r = Math.max(0, now - seg.t0);
        const old = this.rtts.get(path);
        this.rtts.set(path, old === undefined ? r : Math.round(old * 0.6 + r * 0.4));
        break;
      }
      case SegType.Unreliable:
        if (fresh) this.deliverBytes(seg.payload, false);
        break;
    }
    this.pump();
  }

  private onData(path: string, seq: number, flags: number, payload: Uint8Array, now: number): void {
    this.ackDue.add(path);
    const direct = this.io.paths().find((p) => p.name === path)?.direct ?? false;
    this.scheduleAck(direct ? this.o.ackDelayMs : this.o.relayAckDelayMs);
    if (seq < this.rxNext || this.rxBuf.has(seq)) {
      this.stats.duplicates++;
      return;
    }
    if (seq > this.rxNext + this.o.maxQueued) return; // far outside any window: corrupt or hostile
    this.rxBuf.set(seq, { flags, payload: payload.slice() });
    const previousNext = this.rxNext;
    while (this.rxBuf.has(this.rxNext) && !this.stopped) {
      const part = this.rxBuf.get(this.rxNext)!;
      this.rxBuf.delete(this.rxNext);
      this.rxNext++;
      this.assemble(part.flags, part.payload);
    }
    if (!this.rxBuf.size) this.holeSince = null;
    else if (this.rxNext !== previousNext || this.holeSince === null) this.holeSince = now;
  }

  private assemble(flags: number, payload: Uint8Array): void {
    if (flags & FLAG_FIRST) {
      this.rxParts = [];
      this.rxPartBytes = 0;
      this.rxDeflated = (flags & FLAG_DEFLATED) !== 0;
    } else if (!this.rxParts.length) {
      // No FIRST, or the current message already exceeded the byte budget.
      return;
    }
    this.rxParts.push(payload);
    this.rxPartBytes += payload.length;
    if (this.rxPartBytes > this.o.maxMessageBytes) {
      netlog('link-oversize', { peer: this.label, bytes: this.rxPartBytes });
      this.rxParts = [];
      this.rxPartBytes = 0;
      return;
    }
    if (!(flags & FLAG_LAST)) return;
    const whole = new Uint8Array(this.rxPartBytes);
    let at = 0;
    for (const part of this.rxParts) {
      whole.set(part, at);
      at += part.length;
    }
    this.rxParts = [];
    this.rxPartBytes = 0;
    const plain = this.rxDeflated ? inflate(whole, this.o.maxMessageBytes) : whole;
    if (plain) this.deliverBytes(plain, true);
  }

  private deliverBytes(bytes: Uint8Array, reliable: boolean): void {
    let value: unknown;
    try {
      value = JSON.parse(fromUtf8(bytes));
    } catch {
      return;
    }
    this.stats.receivedMessages++;
    this.io.deliver(value, reliable);
  }

  /** re-send on `path`, now, what waits longer than one RTO */
  private kick(path: string, now: number): void {
    const rto = this.rto();
    let budget = this.window();
    for (const [seq, p] of this.unacked) {
      if (p.first === null || budget-- <= 0) break;
      if (now - p.last < rto) continue;
      p.tries++;
      p.last = now;
      this.stats.retransmits++;
      this.transmit(path, seq, p);
    }
  }

  private fastRetransmit(missing: number[], now: number): void {
    const gap = Math.max(40, (this.srtt ?? 200) * 0.5);
    const open = this.io.paths().map((p) => p.name);
    let budget = this.window();
    for (const seq of missing) {
      if (budget-- <= 0) break;
      const p = this.unacked.get(seq);
      if (!p || p.first === null || p.lastSackAck === this.peerAckMax || now - p.last < gap) continue;
      p.lastSackAck = this.peerAckMax;
      p.tries++;
      p.last = now;
      p.paths = open;
      this.stats.retransmits++;
      for (const path of open) this.transmit(path, seq, p);
    }
  }

  private onAck(ack: number, now: number): boolean {
    // Never let an impossible ACK retire in-flight segments or advance liveness.
    if (ack <= this.peerAckMax || this.unacked.get(ack)?.first == null) return false;
    this.peerAckMax = ack;
    let acked = 0;
    for (const [seq, p] of this.unacked) {
      if (seq > ack || p.first === null) break;
      if (p.tries === 0) {
        const ms = now - p.first;
        if (this.srtt === null) {
          this.srtt = ms;
          this.rttvar = ms / 2;
        } else {
          this.rttvar = this.rttvar * 0.75 + Math.abs(this.srtt - ms) * 0.25;
          this.srtt = this.srtt * 0.875 + ms * 0.125;
        }
      }
      this.unacked.delete(seq);
      this.receipts.get(seq)?.('acked');
      acked++;
    }
    this.grow(acked);
    return true;
  }

  private rto(): number {
    const viaDirect = this.directHealthy(this.clock.now(), this.io.paths()) !== null;
    const floor = viaDirect ? this.o.minRtoMs : this.o.minRelayRtoMs;
    if (this.srtt === null) return Math.max(floor, Math.min(this.o.maxRtoMs, (this.rtt() ?? 600) * 1.5 + 200));
    return Math.max(floor, Math.min(this.o.maxRtoMs, this.srtt + Math.max(this.srtt * 0.5, 4 * this.rttvar)));
  }

  // ---------------------------------------------------------------- timer

  tick(now = this.clock.now()): void {
    if (this.stopped) return;
    const open = this.io.paths();
    if (!open.length) return;
    const names = open.map((p) => p.name);
    if (this.unacked.size) {
      const rto = this.rto();
      const due: Array<[number, Pending]> = [];
      for (const [seq, p] of this.unacked) {
        if (p.first === null) break;
        if (now - p.last >= rto * 2 ** Math.min(p.tries, 3)) due.push([seq, p]);
      }
      if (due.length) {
        // a timeout: shrink the window, and re-send only the oldest segments that fit in it. A burst
        // of everything unacknowledged would itself overload a relay socket that carries a few KB.
        this.congestion(now);
        for (const [seq, p] of due.slice(0, this.window())) {
          if (p.tries === 0 && p.paths.length === 1 && open.find((o) => o.name === p.paths[0])?.direct && open.length > 1) {
            // sent on the direct path alone and not acknowledged: avoid it until it speaks again
            this.directSuspectAt = now;
            netlog('direct-suspect', { peer: this.label, seq });
          }
          p.tries++;
          p.last = now;
          p.paths = names;
          this.stats.retransmits++;
          for (const path of names) this.transmit(path, seq, p);
        }
      }
    }
    this.pump();
    const healthy = this.directHealthy(now, open) !== null;
    for (const p of open) {
      const every = p.direct ? this.o.directPingMs : healthy ? this.o.idlePingMs : this.o.relayPingMs;
      if (now - (this.lastPing.get(p.name) ?? 0) >= every) this.ping(p.name);
    }
  }

  /** The peer page restarted (new session): forget every sequence state. */
  reset(peerSid: string): void {
    for (const finish of this.receipts.values()) finish('disconnected');
    this.peerSid = peerSid;
    this.txSeq = 0;
    this.unacked.clear();
    this.rxNext = 1;
    this.rxBuf.clear();
    this.rxParts = [];
    this.rxPartBytes = 0;
    this.holeSince = null;
    this.cancelAck();
    this.ackDue.clear();
    this.rtts.clear();
    this.lastRx.clear();
    this.openedAt.clear();
    this.lastPing.clear();
    this.srtt = null;
    this.rttvar = 0;
    this.directSuspectAt = null;
    this.staleNoticeAt = -Infinity;
    this.lastCut = -Infinity;
    this.peerAckMax = 0;
    this.peerPingT0.clear();
    this.pongT0.clear();
    this.unrelOut = 0;
    this.unrelIn = 0;
    this.cwnd = Math.min(8, this.o.windowRelay);
    this.ssthresh = this.o.windowDirect;
    this.lastHeard = this.clock.now();
  }

  stop(reason: 'closed' | 'disconnected' = 'disconnected'): void {
    this.stopped = true;
    for (const finish of this.receipts.values()) finish(reason);
    this.cancelAck();
    this.unacked.clear();
    this.rxBuf.clear();
  }
}
