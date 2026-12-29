/**
 * A relay path over public Nostr relays: independent servers run by different people, often
 * reachable where MQTT brokers and WebRTC are not.
 *
 * Frames travel as EPHEMERAL events (kind 25050: relays forward them to live subscribers and do not
 * store them) tagged ['t', topic], where the topic is derived from the room's public topic and the
 * recipient (one topic per peer plus one for the room). Neither the room code nor any peer key
 * appears on a relay; the content is the already-encrypted frame in base64. Events are signed with a
 * throwaway key, as Nostr requires.
 *
 * The path keeps sockets to several relays, subscribes on all of them, publishes each frame on
 * `fanout` relays in rotation (preferring the ones the recipient listens on), drops relays that
 * refuse us, reconnects with backoff, and hops connections: some networks (seen in Russia in
 * 2025-2026) let a TLS connection to foreign hosting carry only ~10-16 KB and then freeze it
 * silently. Every EVENT is answered by an OK, so an overdue OK means a frozen socket: a fresh socket
 * replaces it and the unconfirmed events go out again. The bytes a socket carried before freezing are
 * remembered per relay and later sockets are replaced in advance at 70% of that.
 *
 * Ported from influence-web `nostrRelay.ts` (NostrBus).
 */
import { Emitter } from '../util/emitter.js';
import { backoff, BoundedSet } from '../util/backoff.js';
import { fromB64, toB64 } from '../util/bytes.js';
import { netlog } from '../util/log.js';
import type { Clock } from '../util/timers.js';
import { generateSecret } from '../crypto/schnorr.js';
import { eventId, isEventShape, signEvent } from '../nostr/event.js';
import { defaultWsFactory, WS_OPEN, type WsFactory, type WsLike } from '../nostr/socket.js';
import { subTopic } from '../room/secrets.js';
import type { PeerId } from '../identity.js';
import type { Path, PathContext, PathEvents, PathFactory } from './types.js';
import { DEFAULT_NOSTR_RELAYS } from './defaults.js';

export const EPHEMERAL_KIND = 25050;

export interface NostrPathOptions {
  relays?: readonly string[];
  name?: string;
  /** Relays per addressed frame (default 2); room broadcasts use twice this many, in rotation. */
  fanout?: number;
  /** outbound raw frame bytes (content is base64 of it) */
  maxFrame?: number;
  /** how long to wait for relay activity while EVENTs await OK */
  okTimeoutMs?: number;
  /** socket opening deadline; no relay up this long after the start → error event */
  connectTimeoutMs?: number;
  /** relays used at once (default 8); the rest of the list stands by and replaces relays that fail */
  maxRelays?: number;
  ws?: WsFactory;
}

interface Route {
  topic: string;
  mask: number;
  turn: number;
}

interface Conn {
  url: string;
  index: number;
  /** connecting / in use (a standby relay is not started until needed) */
  started: boolean;
  ws: WsLike | null;
  /** replacement socket being opened (connection hopping) */
  next: WsLike | null;
  up: boolean;
  dead: boolean;
  deadReason: string | null;
  fails: number;
  everUp: boolean;
  limited: number[];
  timer: unknown;
  deadline: unknown;
  tx: number;
  rx: number;
  txOk: number;
  lastRxAt: number;
  waitingSince: number;
  silent: number;
  lastHop: number;
  hopFails: number;
  hopAfter: number;
  unconfirmed: Map<string, { at: number; text: string }>;
  budget: number | null;
  freezes: number;
  sent: number;
}

// Room caps outbound frames at 16 KiB, independently of our local send limit.
const MAX_INBOUND_FRAME = 16_384;
const REFUSED = /^(blocked|banned|restricted|pow|auth-required|invalid|error)/i;

export class NostrPath implements Path {
  readonly kind = 'nostr' as const;
  readonly direct = false;
  readonly name: string;
  readonly maxFrame: number;
  readonly events = new Emitter<PathEvents>();
  private conns: Conn[] = [];
  private standby: Conn[];
  private secret = generateSecret();
  private room: Route;
  private myTopic: string;
  private peers = new Map<PeerId, Route>();
  private seen = new BoundedSet<string>(4096);
  private pending: Array<{ to: PeerId | null; frame: Uint8Array }> = [];
  private sub = `hl${Math.random().toString(36).slice(2, 10)}`;
  private closed = false;
  private wasUp = false;
  private watch: unknown;
  private failTimer: unknown;
  private promoteTimer: unknown;
  private ws: WsFactory;
  private clock: Clock;
  private okTimeoutMs: number;
  private connectTimeoutMs: number;
  private fanout: number;

  constructor(
    private ctx: PathContext,
    o: NostrPathOptions = {},
  ) {
    this.name = o.name ?? 'nostr';
    this.maxFrame = o.maxFrame ?? 2400;
    this.ws = o.ws ?? defaultWsFactory;
    this.clock = ctx.clock;
    this.okTimeoutMs = o.okTimeoutMs ?? 1500;
    this.connectTimeoutMs = o.connectTimeoutMs ?? 12_000;
    this.fanout = Math.max(1, Math.floor(o.fanout ?? 2) || 1);
    this.room = { topic: subTopic(ctx.secrets.topic, 'nostr-room'), mask: 0, turn: 0 };
    this.myTopic = this.routeOf(ctx.self).topic;
    const relays = [...new Set(o.relays ?? DEFAULT_NOSTR_RELAYS)];
    this.conns = relays.map((url, index) => ({
      url,
      index,
      started: false,
      ws: null,
      next: null,
      up: false,
      dead: false,
      deadReason: null,
      fails: 0,
      everUp: false,
      limited: [],
      timer: null,
      deadline: null,
      tx: 0,
      rx: 0,
      txOk: 0,
      lastRxAt: 0,
      waitingSince: 0,
      silent: 0,
      lastHop: 0,
      hopFails: 0,
      hopAfter: 0,
      unconfirmed: new Map(),
      budget: null,
      freezes: 0,
      sent: 0,
    }));
    const active = Math.max(1, Math.floor(o.maxRelays ?? 8) || 1);
    this.standby = this.conns.slice(active);
    const initial = this.conns.slice(0, active);
    for (const conn of initial) this.startConn(conn);
    this.promoteTimer = this.clock.setTimeout(() => {
      const up = this.conns.filter((c) => c.up).length;
      let missing = Math.min(this.standby.length, Math.min(2, active) - up);
      for (const conn of initial) {
        if (missing <= 0) break;
        if (conn.started && !conn.up && !conn.dead && this.promote(conn)) missing--;
      }
    }, 6000);
    this.failTimer = this.clock.setTimeout(() => {
      this.failTimer = null;
      if (!this.closed && !this.conns.some((c) => c.everUp)) this.events.emit('error', 'unreachable', 'no Nostr relay is reachable');
    }, this.connectTimeoutMs);
    this.watch = this.clock.setInterval(() => this.watchdog(), Math.max(100, Math.min(500, this.okTimeoutMs / 4)));
  }

  private routeOf(peer: PeerId): Route {
    let route = this.peers.get(peer);
    if (!route) {
      route = { topic: subTopic(this.ctx.secrets.topic, `nostr-peer:${peer}`), mask: 0, turn: 0 };
      this.peers.set(peer, route);
      if (this.peers.size > Math.max(256, this.ctx.maxPeers)) this.peers.delete(this.peers.keys().next().value!);
    }
    return route;
  }

  get up(): boolean {
    return this.conns.some((c) => c.up && !c.dead);
  }

  reachable(_peer: PeerId): boolean {
    return this.up;
  }

  bind(): void {}

  /** bitmask of the relays (by list position) we can be reached on */
  hint(): number {
    let mask = 0;
    for (const c of this.conns) if (c.up && !c.dead && c.index < 31) mask |= 1 << c.index;
    return mask;
  }

  setPeerHint(peer: PeerId, hint: unknown): void {
    if (Number.isSafeInteger(hint) && (hint as number) >= 0) this.routeOf(peer).mask = hint as number;
  }

  status(): Record<string, unknown> {
    return {
      relays: this.conns.filter((c) => c.started).map((c) => ({ url: c.url, up: c.up, dead: c.deadReason, freezes: c.freezes, sent: c.sent })),
    };
  }

  // ---------------------------------------------------------------- sockets

  private startConn(conn: Conn): void {
    if (conn.started) return;
    conn.started = true;
    this.connect(conn);
  }

  /** Transfer one relay slot. Displaced dials can recover after other standbys have had a turn. */
  private promote(conn: Conn): boolean {
    if (this.closed) return false;
    const standby = this.standby.shift();
    if (!standby) return false;
    if (!conn.dead) {
      conn.started = false;
      conn.fails = 0;
      this.stopSockets(conn);
      this.standby.push(conn);
    }
    this.startConn(standby);
    return true;
  }

  private connect(conn: Conn, hop = false): void {
    if (this.closed || !conn.started || conn.dead || conn.next) return;
    if (!hop && conn.ws) return;
    if (hop && this.clock.now() < conn.hopAfter) return;
    let ws: WsLike;
    try {
      ws = this.ws(conn.url);
    } catch {
      if (hop && conn.ws) this.abort(conn.ws);
      else this.retry(conn);
      return;
    }
    if (hop) conn.next = ws;
    else conn.ws = ws;
    const current = () => conn.ws === ws || conn.next === ws;
    const deadline = this.clock.setTimeout(() => {
      if (current()) this.abort(ws);
    }, hop ? this.okTimeoutMs * 3 : this.connectTimeoutMs);
    conn.deadline = deadline;
    ws.onopen = () => {
      this.clock.clearTimeout(deadline);
      if (!current() || this.closed) return;
      // limit 0: only live events, never stored ones
      const req = JSON.stringify(['REQ', this.sub, { kinds: [EPHEMERAL_KIND], '#t': [this.room.topic, this.myTopic], limit: 0 }]);
      try {
        ws.send(req);
      } catch {
        this.abort(ws);
        return;
      }
      if (conn.timer !== null) this.clock.clearTimeout(conn.timer);
      conn.timer = null;
      const hopping = conn.next === ws;
      const old = hopping ? conn.ws : null;
      if (hopping) {
        conn.hopFails = 0;
        conn.next = null;
        conn.ws = ws;
        conn.lastHop = this.clock.now();
      }
      conn.tx = req.length;
      conn.rx = 0;
      conn.txOk = 0;
      conn.lastRxAt = conn.waitingSince = this.clock.now();
      // events still unconfirmed on the previous socket go out again here (copies are dropped by id).
      // Only the newest ones that fit in half of the byte budget this relay allows a socket: carrying
      // more would freeze the fresh socket at once, and the link layer re-sends older data anyway.
      let carry = [...conn.unconfirmed];
      if (conn.budget !== null) {
        const allowance = conn.budget * 0.5 - req.length;
        let used = 0;
        let from = carry.length;
        while (from > 0 && used + carry[from - 1][1].text.length <= allowance) used += carry[--from][1].text.length;
        if (from > 0) netlog('nostr-carry-trimmed', { relay: conn.url, dropped: from });
        carry = carry.slice(from);
      }
      conn.unconfirmed.clear();
      const now = this.clock.now();
      for (const [id, u] of carry) conn.unconfirmed.set(id, { at: now, text: u.text });
      if (hopping) {
        netlog('nostr-hop', { relay: conn.url, carried: carry.length });
        this.closeSocket(old);
      }
      for (const [, u] of carry) {
        try {
          ws.send(u.text);
        } catch {
          this.abort(ws);
          return;
        }
        conn.tx += u.text.length;
      }
      conn.up = true;
      conn.everUp = true;
      conn.fails = 0;
      this.changed();
    };
    ws.onmessage = (ev) => {
      if (conn.ws !== ws) return;
      const data = typeof ev.data === 'string' ? ev.data : '';
      conn.rx += data.length;
      conn.lastRxAt = this.clock.now();
      let m: unknown;
      try {
        m = JSON.parse(data);
      } catch {
        return;
      }
      if (!Array.isArray(m)) return;
      switch (m[0]) {
        case 'EVENT':
          if (m[1] === this.sub) this.onEvent(m[2]);
          break;
        case 'OK': {
          const u = conn.unconfirmed.get(String(m[1]));
          conn.waitingSince = this.clock.now();
          if (u) {
            conn.txOk += u.text.length;
            conn.silent = 0;
            conn.unconfirmed.delete(String(m[1]));
          }
          if (m[2] === false) {
            const reason = String(m[3] ?? '');
            netlog('nostr-refused', { relay: conn.url, reason });
            if (REFUSED.test(reason)) this.drop(conn, reason);
            else if (/^rate-limited/i.test(reason)) {
              const now = this.clock.now();
              conn.limited = conn.limited.filter((t) => now - t < 30_000);
              conn.limited.push(now);
              if (conn.limited.length >= 3) this.drop(conn, reason);
            }
          }
          break;
        }
        case 'CLOSED':
          if (m[1] === this.sub) this.drop(conn, `subscription closed: ${String(m[2] ?? '')}`);
          break;
        default:
          break;
      }
      this.maybeHop(conn);
    };
    ws.onclose = () => {
      this.clock.clearTimeout(deadline);
      if (conn.next === ws) {
        // the replacement did not open: wait before the next try, stop using a frozen socket
        conn.next = null;
        conn.hopAfter = this.clock.now() + backoff(conn.hopFails++);
        if (!conn.ws) this.retry(conn);
        else if (conn.unconfirmed.size && conn.up) {
          conn.up = false;
          this.changed();
          if (conn.timer !== null) this.clock.clearTimeout(conn.timer);
          conn.timer = this.clock.setTimeout(
            () => {
              conn.timer = null;
              const old = conn.ws;
              conn.ws = null;
              this.closeSocket(old);
              this.connect(conn);
            },
            Math.max(0, conn.hopAfter - this.clock.now()),
          );
        }
        return;
      }
      if (conn.ws !== ws) return;
      conn.ws = null;
      conn.up = false;
      this.changed();
      if (!conn.next) this.retry(conn);
    };
    ws.onerror = () => {
      /* close follows */
    };
  }

  private closeSocket(ws: WsLike | null): void {
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  }

  private abort(ws: WsLike): void {
    this.closeSocket(ws);
    // Don't wait for a close event that may never arrive. A later one is ignored by identity.
    ws.onclose?.({});
  }

  private retry(conn: Conn): void {
    if (this.closed || !conn.started || conn.dead) return;
    if (conn.fails === 2 && this.promote(conn)) return;
    if (conn.timer !== null) this.clock.clearTimeout(conn.timer);
    conn.timer = this.clock.setTimeout(() => {
      conn.timer = null;
      this.connect(conn);
    }, backoff(conn.fails++));
  }

  private watchdog(): void {
    if (this.closed) return;
    const now = this.clock.now();
    for (const conn of this.conns) {
      if (!conn.up || !conn.ws || conn.next) continue;
      // Replay eviction must not reset the deadline for a socket that stopped answering.
      const waiting = now - conn.waitingSince;
      if (!conn.unconfirmed.size || waiting < this.okTimeoutMs) continue;
      // Frozen: no traffic for one timeout, or other traffic but no OK for two.
      const noRx = now - conn.lastRxAt >= this.okTimeoutMs;
      const noOk = waiting >= this.okTimeoutMs * 2 && conn.unconfirmed.size >= 2;
      if (!noRx && !noOk) {
        // a slow relay, or one that skipped an OK: forget events left unconfirmed for long
        for (const [id, u] of conn.unconfirmed) if (now - u.at > this.okTimeoutMs * 3) conn.unconfirmed.delete(id);
        continue;
      }
      conn.freezes++;
      netlog('nostr-frozen', { relay: conn.url, tx: conn.tx, rx: conn.rx, ok: conn.txOk, waiting: conn.unconfirmed.size });
      if (conn.txOk === 0) {
        if (++conn.silent >= 3) {
          this.drop(conn, 'no answers');
          continue;
        }
      } else {
        const carried = Math.max(5000, conn.txOk + conn.rx);
        conn.budget = conn.budget === null ? carried : Math.min(conn.budget, carried);
      }
      this.connect(conn, true);
    }
  }

  private maybeHop(conn: Conn, extra = 0): boolean {
    const b = conn.budget;
    if (b === null || conn.next || !conn.up) return !!conn.next;
    if (conn.tx + conn.rx < 600 || conn.tx + conn.rx + extra <= b * 0.7 || this.clock.now() - conn.lastHop < 1500) return false;
    netlog('nostr-hop-early', { relay: conn.url, tx: conn.tx, rx: conn.rx });
    this.connect(conn, true);
    return !!conn.next;
  }

  private stopSockets(conn: Conn): void {
    if (conn.timer !== null) this.clock.clearTimeout(conn.timer);
    if (conn.deadline !== null) this.clock.clearTimeout(conn.deadline);
    conn.timer = conn.deadline = null;
    const { ws, next } = conn;
    conn.ws = conn.next = null;
    this.closeSocket(ws);
    this.closeSocket(next);
  }

  private drop(conn: Conn, reason: string): void {
    if (conn.dead) return;
    conn.dead = true;
    conn.deadReason = reason;
    conn.up = false;
    netlog('nostr-drop', { relay: conn.url, reason });
    this.stopSockets(conn);
    conn.unconfirmed.clear();
    this.events.emit('error', 'relay-dropped', `${conn.url}: ${reason}`);
    this.promote(conn);
    this.changed();
  }

  private changed(): void {
    const up = this.up;
    if (up === this.wasUp) return;
    this.wasUp = up;
    if (up) {
      for (const p of this.pending.splice(0)) this.send(p.to, p.frame);
      this.events.emit('up');
    } else this.events.emit('down');
  }

  private onEvent(e: unknown): void {
    if (!isEventShape(e) || e.kind !== EPHEMERAL_KIND || this.seen.has(e.id)) return;
    if (e.content.length > Math.ceil(MAX_INBOUND_FRAME / 3) * 4) return;
    if (!e.tags.some((t) => t[0] === 't' && (t[1] === this.myTopic || t[1] === this.room.topic))) return;
    // The room authenticates the frame. Check the wrapper id before deduplicating across relays
    // so a corrupt copy cannot suppress the intact one.
    if (eventId(e) !== e.id) return;
    const frame = fromB64(e.content);
    if (!frame || frame.length > MAX_INBOUND_FRAME) return;
    this.seen.add(e.id);
    this.events.emit('frame', frame, null);
  }

  private write(conn: Conn, text: string, id: string): void {
    if (!conn.ws) return;
    const now = this.clock.now();
    conn.sent++;
    const hopping = conn.next || this.maybeHop(conn, text.length);
    // Queue before writing: an exception or failed hop must preserve the frame for reconnect.
    if (!conn.unconfirmed.size) conn.waitingSince = now;
    conn.unconfirmed.set(id, { at: now, text });
    if (conn.unconfirmed.size > 200) conn.unconfirmed.delete(conn.unconfirmed.keys().next().value as string);
    if (hopping || !conn.ws) return;
    const ws = conn.ws;
    try {
      ws.send(text);
      conn.tx += text.length;
    } catch {
      this.abort(ws);
    }
  }

  private recipients(route: Route): Conn[] {
    const live = this.conns.filter((c) => c.up && !c.dead);
    const n = Math.min(live.length, route === this.room ? this.fanout * 2 : this.fanout);
    if (n === live.length) return live;
    const turn = route.turn++;
    const rotate = (relays: Conn[], count: number) => Array.from({ length: count }, (_, i) => relays[(turn * count + i) % relays.length]);
    // Repeating room hellos cover every live relay, including those recovered after a freeze.
    if (route === this.room) return rotate(live, n);
    const hinted = live.filter((c) => c.index < 31 && route.mask & (1 << c.index));
    let preferred = hinted.length ? hinted : live;
    const smooth = preferred.filter((c) => c.freezes === 0);
    if (smooth.length >= n) preferred = smooth;
    if (preferred.length === live.length) return rotate(live, n);
    // Positions can mean different relays on each peer. Reserve a rotating fallback slot,
    // alternating with the preference when fanout is one. Each peer has an independent turn.
    const fallback = live.filter((c) => !preferred.includes(c));
    if (n === 1) {
      const relays = turn % 2 ? fallback : preferred;
      return [relays[Math.floor(turn / 2) % relays.length]];
    }
    const count = Math.min(n - 1, preferred.length);
    return [...rotate(preferred, count), ...rotate(fallback, n - count)];
  }

  send(to: PeerId | null, frame: Uint8Array): boolean {
    if (this.closed) return false;
    if (frame.length > this.maxFrame) throw new Error(`nostr path: frame ${frame.length} > ${this.maxFrame}`);
    if (!this.up) {
      this.pending.push({ to, frame });
      if (this.pending.length > 32) this.pending.shift();
      return true;
    }
    const route = to === null ? this.room : this.routeOf(to);
    const ev = signEvent(this.secret, { kind: EPHEMERAL_KIND, created_at: Math.floor(this.clock.now() / 1000), tags: [['t', route.topic]], content: toB64(frame) }, this.ctx.random);
    const text = JSON.stringify(['EVENT', ev]);
    for (const conn of this.recipients(route)) this.write(conn, text, ev.id);
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clock.clearTimeout(this.promoteTimer);
    if (this.failTimer !== null) this.clock.clearTimeout(this.failTimer);
    this.clock.clearInterval(this.watch);
    for (const c of this.conns) {
      if (c.timer !== null) this.clock.clearTimeout(c.timer);
      if (c.deadline !== null) this.clock.clearTimeout(c.deadline);
      c.timer = null;
      const { ws, next } = c;
      c.ws = c.next = null;
      c.up = false;
      try {
        if (ws && ws.readyState === WS_OPEN) ws.send(JSON.stringify(['CLOSE', this.sub]));
      } catch {
        /* still close both sockets */
      }
      this.closeSocket(ws);
      this.closeSocket(next);
      c.unconfirmed.clear();
    }
    this.pending = [];
    this.events.emit('down');
  }
}

export function nostrPath(options: NostrPathOptions = {}): PathFactory {
  return (ctx) => new NostrPath(ctx, options);
}
