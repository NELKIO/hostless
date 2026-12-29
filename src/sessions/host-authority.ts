/**
 * HostAuthority: the host's page owns the state; everyone else sends requests and follows. For
 * games with many players (2-16) or expensive rules. All seated guests receive the complete engine
 * state and actions; keep private host data separate.
 *
 *   guest → host   join, req{id, action}
 *   host → seats   act{seq, seat, kind, action, hash}   (kind: 'join' | 'leave' | 'act')
 *   host → guest   welcome{seat, seq, state}, ok{id, seq}, rej{id, reason}, snap{seq, state}
 *   host → all     host{seq, hash} heartbeat
 *
 * Guests apply every act to a shadow copy and compare its hash with the host's. A mismatch or a gap
 * asks for a snapshot. Seats are bound to identities, so a guest that reloads with the same seat
 * identity gets its seat back until released. With a durable seat, the host commits state and recent
 * answers before publishing an act. Retry protection is per seat, not across release and rejoin.
 * Ported in spirit from influence-web `battleRoom.ts`.
 */
import { Emitter } from '../util/emitter.js';
import { realClock, type Clock } from '../util/timers.js';
import { randomHex } from '../util/bytes.js';
import { sha256Hex } from '../crypto/hash.js';
import { cloneJson, isRecord, stableJson } from '../util/stable-json.js';
import { isPeerId, type PeerId } from '../identity.js';
import type { Room, RoomMessage } from '../room/room.js';
import type { Seat } from '../storage/seats.js';

export const AUTHORITY_PROTOCOL = 1;
const TICK_MS = 500;

// A retry may arrive after newer requests (e.g. a refused send). Retain a window on either side
// of the oldest unanswered request, in memory and on disk.
const REQUEST_WINDOW = 50;
const MEMO_LIMIT = 2 * REQUEST_WINDOW;

export interface AuthorityEngine<S, A = unknown> {
  /** the initial state (host only) */
  init(): S;
  /** a player takes `seat` (also replayed by guests) */
  join?(state: S, seat: number, meta: Record<string, unknown>): S;
  leave?(state: S, seat: number): S;
  /** next state, or null to reject; a string rejects with that reason */
  apply(state: S, seat: number, action: A): S | null | string;
  validateAction?(action: unknown): boolean;
  hash?(state: S): string;
}

export interface HostJournal<S = unknown> {
  v: 1;
  code: string;
  role: 'host' | 'guest';
  seq: number;
  state: S | null;
  seats: Record<PeerId, number>;
  /** guest: the host it follows */
  host?: PeerId | null;
  /** host: answers to recent requests per peer, stored with the state they produced */
  answered?: Record<PeerId, Array<[string, unknown]>>;
}

export interface AuthorityEvents<S, A> {
  [event: string]: unknown[];
  /** the state changed (host and guests) */
  state: [state: S, info: { seq: number; seat: number; kind: 'join' | 'leave' | 'act' | 'snapshot'; action?: A }];
  /** guest: our seat */
  seat: [seat: number];
  /** guest: our seat and shadow state were cleared by a leave or a full room */
  released: [];
  /** host: a proposed action, join or release could not be committed */
  'storage-error': [];
  /** guest: a request of ours was refused */
  rejected: [info: { id: string; reason: string }];
  accepted: [info: { id: string; seq: number }];
  /** guest: the shadow state diverged and was replaced by a snapshot */
  desync: [info: { seq: number }];
  /** guest: the room is full */
  full: [];
  /** guest: the host appeared / went quiet */
  host: [info: { peer: PeerId | null; online: boolean }];
}

export interface HostAuthorityOptions<S, A> {
  room: Room;
  engine: AuthorityEngine<S, A>;
  role: 'host' | 'guest';
  /** guests: pin the host (its peer id, or a ≥ 8 hex prefix from the invite link); default: the
   *  first peer that announces itself as host, remembered in the seat journal */
  host?: string;
  maxSeats?: number;
  seat?: Seat<HostJournal<S>> | null;
  /** guest meta sent with join */
  meta?: Record<string, unknown>;
  channel?: string;
  clock?: Clock;
  /** Rounded up to a whole number of 500 ms ticks (minimum one tick). */
  heartbeatMs?: number;
}

type Msg<S, A> =
  | { v: number; t: 'host'; seq: number; hash: string }
  | { v: number; t: 'join'; meta: Record<string, unknown>; attempt?: string }
  | { v: number; t: 'welcome'; seat: number; seq: number; state: S }
  | { v: number; t: 'full' }
  | { v: number; t: 'req'; id: string; action: A }
  | { v: number; t: 'ok'; id: string; seq: number }
  | { v: number; t: 'rej'; id: string; reason: string }
  | { v: number; t: 'act'; seq: number; seat: number; kind: 'join' | 'leave' | 'act'; action: unknown; meta?: Record<string, unknown>; hash: string }
  | { v: number; t: 'want'; seq: number }
  | { v: number; t: 'snap'; seq: number; state: S };

// Only well-formed host messages can establish a pin or refresh host liveness.
function validHostMessage<S, A>(m: Msg<S, A>): boolean {
  const sequence = (n: number) => Number.isSafeInteger(n) && n >= 0;
  switch (m.t) {
    case 'host':
      return sequence(m.seq) && typeof m.hash === 'string';
    case 'welcome':
      return sequence(m.seq) && Number.isSafeInteger(m.seat) && m.seat > 0 && m.state != null;
    case 'snap':
      return sequence(m.seq) && m.state != null;
    case 'act':
      return sequence(m.seq) && Number.isSafeInteger(m.seat) && m.seat >= 0 && typeof m.hash === 'string' &&
        (m.kind === 'join' || m.kind === 'leave' || m.kind === 'act');
    case 'ok':
      return typeof m.id === 'string' && sequence(m.seq);
    case 'rej':
      return typeof m.id === 'string' && typeof m.reason === 'string';
    case 'full':
      return true;
    default:
      return false;
  }
}

export class HostAuthority<S, A = unknown> {
  readonly events = new Emitter<AuthorityEvents<S, A>>();
  readonly room: Room;
  readonly isHost: boolean;
  private engine: AuthorityEngine<S, A>;
  private journalSeat: Seat<HostJournal<S>> | null;
  private channelName: string;
  private clock: Clock;
  private maxSeats: number;
  private heartbeatMs: number;
  private meta: Record<string, unknown>;
  private _state: S | null = null;
  private seq = 0;
  /** host: current seats (stable across reloads) */
  private seatOf = new Map<PeerId, number>();
  /** host: invalidate a released attempt, not a new guest session on the same link */
  private joins = new Map<PeerId, { attempt: string; released: boolean }>();
  /** host: recent request ids per peer (duplicates are answered, not re-applied) */
  private answered = new Map<PeerId, Map<string, Msg<S, A>>>();
  private hostPeer: PeerId | null;
  private hostPin: string | null;
  private hostSeen = 0;
  private hostOnline = false;
  private mySeat: number | null = null;
  private buffered = new Map<number, Extract<Msg<S, A>, { t: 'act' }>>();
  private gapSince = 0;
  private wantAt = 0;
  private joinAt = 0;
  private joinAttempt?: string;
  private awaitingWelcome = false;
  private fullAt = 0;
  private released = false;
  private requestsIssued = 0;
  private outstanding = new Map<string, { action: A; at: number; index: number }>();
  private offs: Array<() => void> = [];
  private timer: unknown;
  private destroyed = false;

  constructor(opts: HostAuthorityOptions<S, A>) {
    this.room = opts.room;
    this.engine = opts.engine;
    this.isHost = opts.role === 'host';
    this.journalSeat = opts.seat ?? null;
    this.channelName = opts.channel ?? 'ha';
    this.clock = opts.clock ?? realClock;
    this.maxSeats = opts.maxSeats ?? 16;
    this.heartbeatMs = Math.max(1, Math.ceil((opts.heartbeatMs ?? 3000) / TICK_MS)) * TICK_MS;
    this.meta = opts.meta ?? {};
    this.hostPin = opts.host ? opts.host.toLowerCase() : null;
    this.hostPeer = this.hostPin && this.hostPin.length === 64 ? this.hostPin : null;
    if (this.journalSeat && this.journalSeat.peerId !== this.room.peerId) throw new Error('hostless: the seat identity must be the room identity');
    const j = this.journalSeat?.journal;
    if (this.isHost) {
      if (this.journalSeat && j !== null) {
        if (!j || !this.restoreHost(j)) throw new Error('hostless: invalid or incompatible host journal');
      } else {
        this._state = this.engine.init();
        this.seatOf.set(this.room.peerId, 0);
        if (this.engine.join) this._state = this.engine.join(this._state, 0, this.meta);
        if (!this.fitsSnapshot(this._state, this.seq)) throw new Error('hostless: initial host state too large');
        if (!this.commitHost(this._state, this.seq, this.seatOf, this.answered)) throw new Error('hostless: could not commit initial host state');
      }
      this.mySeat = 0;
    } else if (j && j.v === 1 && j.code === this.room.code && j.role === 'guest' && isPeerId(j.host) && (!this.hostPin || j.host.startsWith(this.hostPin))) {
      this.hostPeer = j.host;
      const seat = j.seats?.[this.room.peerId];
      if (Number.isSafeInteger(seat) && seat > 0 && Number.isSafeInteger(j.seq) && j.seq >= 0 && j.state != null) {
        this.seq = j.seq;
        this._state = j.state;
        this.mySeat = seat;
      }
    }
    const ch = this.room.channel<Msg<S, A>>(this.channelName);
    this.offs.push(
      ch.on((m: RoomMessage<Msg<S, A>>) => this.receive(m.peer, m.data)),
      this.room.on('peer-join', (p) => this.onPeer(p.id)),
      this.room.on('peer-restart', (p) => this.onPeer(p.id)),
      this.room.on('peer-leave', (p) => this.joins.delete(p.id)),
    );
    this.timer = this.clock.setInterval(() => this.tick(), TICK_MS);
    queueMicrotask(() => {
      if (this.destroyed) return;
      if (this.isHost) this.heartbeat();
      else for (const p of this.room.getPeers()) this.onPeer(p.id);
    });
  }

  // ---------------------------------------------------------------- queries

  get state(): S | null {
    return this._state;
  }

  get seatNumber(): number | null {
    return this.mySeat;
  }

  get version(): number {
    return this.seq;
  }

  get host(): PeerId | null {
    return this.isHost ? this.room.peerId : this.hostPeer;
  }

  /** host: peer id → seat */
  get seats(): Record<PeerId, number> {
    return Object.fromEntries(this.seatOf);
  }

  private hashOf(state: S): string {
    return this.engine.hash ? this.engine.hash(state) : sha256Hex(stableJson(state)).slice(0, 24);
  }

  // ---------------------------------------------------------------- actions

  /**
   * Act. The host applies at once; a guest sends a request and the state changes when the host's
   * act comes back. Returns the request id (guest) or the new seq (host), or null if refused locally
   * (including host storage failure or a guest window of 50 requests awaiting its oldest answer).
   */
  act(action: A): string | number | null {
    if (this.destroyed) return null;
    // Retries must carry the same action, even if the caller reuses its input object.
    try {
      action = cloneJson(action);
    } catch {
      return null;
    }
    if (this.isHost) {
      const r = this.applyHost(this.room.peerId, 0, action);
      return typeof r === 'number' ? r : null;
    }
    if (this.mySeat === null || !this.hostPeer) return null;
    const oldest = this.outstanding.values().next().value;
    if (oldest && this.requestsIssued - oldest.index >= REQUEST_WINDOW) return null;
    const id = randomHex(8);
    const request = { v: AUTHORITY_PROTOCOL, t: 'req', id, action } as const;
    if (!this.room.fits(request, this.channelName)) return null;
    this.outstanding.set(id, { action, at: this.clock.now(), index: this.requestsIssued++ });
    this.send(this.hostPeer, request);
    return id;
  }

  /** Host: free a seat, not a ban. Retries of the released join are ignored until reconnect;
   * a new guest session can rejoin. A guest that missed the leave may keep its cached seat. */
  release(peer: PeerId): boolean {
    if (this.destroyed || !this.isHost) return false;
    const seat = this.seatOf.get(peer);
    if (seat === undefined || seat === 0) return false;
    const next = this.engine.leave ? this.engine.leave(cloneJson(this._state as S), seat) : this._state as S;
    return typeof this.commitAct(peer, seat, 'leave', null, next) === 'number';
  }

  // ---------------------------------------------------------------- host side

  private send(peer: PeerId, msg: Msg<S, A>): void {
    if (!this.destroyed) this.room.send(peer, msg, { channel: this.channelName });
  }

  private broadcast(msg: Msg<S, A>): void {
    this.room.broadcast(msg, { channel: this.channelName });
  }

  private restoreHost(j: HostJournal<S>): boolean {
    if (j.v !== 1 || j.code !== this.room.code || j.role !== 'host' || !Number.isSafeInteger(j.seq) || j.seq < 0 ||
        j.state == null || !this.fitsSnapshot(j.state, j.seq) || !isRecord(j.seats) || j.seats[this.room.peerId] !== 0) return false;
    const taken = new Set<number>();
    for (const [peer, seat] of Object.entries(j.seats)) {
      if (!isPeerId(peer) || !Number.isSafeInteger(seat) || seat < 0 || seat >= this.maxSeats || taken.has(seat)) return false;
      taken.add(seat);
      this.seatOf.set(peer, seat);
    }
    if (j.answered !== undefined && !isRecord(j.answered)) return false;
    for (const [peer, list] of Object.entries(j.answered ?? {})) {
      if (!this.seatOf.has(peer)) continue;
      if (!Array.isArray(list)) return false;
      const memo = new Map<string, Msg<S, A>>();
      for (const entry of list.slice(-MEMO_LIMIT)) {
        if (!Array.isArray(entry)) return false;
        const [id, raw] = entry;
        if (!isRecord(raw) || raw.v !== AUTHORITY_PROTOCOL || raw.id !== id || (raw.t !== 'ok' && raw.t !== 'rej')) return false;
        const answer = raw as unknown as Msg<S, A>;
        if (!validHostMessage(answer) || (answer.t === 'ok' && answer.seq > j.seq)) return false;
        memo.set(id, answer);
      }
      this.answered.set(peer, memo);
    }
    this.seq = j.seq;
    this._state = j.state;
    return true;
  }

  private commitHost(state: S, seq: number, seats: Map<PeerId, number>, answers: Map<PeerId, Map<string, Msg<S, A>>>): boolean {
    if (!this.journalSeat) return true;
    const answered: Record<PeerId, Array<[string, unknown]>> = {};
    for (const [peer, memo] of answers) answered[peer] = [...memo];
    return this.journalSeat.commit({ v: 1, code: this.room.code, role: 'host', seq, state, seats: Object.fromEntries(seats), host: null, answered });
  }

  private heartbeat(peer?: PeerId): void {
    if (!this.isHost || this._state === null) return;
    const msg: Msg<S, A> = { v: AUTHORITY_PROTOCOL, t: 'host', seq: this.seq, hash: this.hashOf(this._state) };
    if (peer) this.send(peer, msg);
    else this.broadcast(msg);
  }

  private fitsSnapshot(state: S, seq: number): boolean {
    // A welcome contains all the fields of a snapshot plus the assigned seat.
    return this.room.fits({ v: AUTHORITY_PROTOCOL, t: 'welcome', seat: this.maxSeats - 1, seq, state }, this.channelName);
  }

  private commitAct(peer: PeerId, seat: number, kind: 'join' | 'leave' | 'act', action: unknown, next: S, meta?: Record<string, unknown>, id?: string): number | 'too large' | null {
    const seq = this.seq + 1;
    if (!this.fitsSnapshot(next, seq)) return 'too large';
    const seats = new Map(this.seatOf);
    const answers = new Map(this.answered);
    if (kind === 'join') seats.set(peer, seat);
    if (kind === 'leave') {
      seats.delete(peer);
      answers.delete(peer);
    }
    const ok = id === undefined ? null : ({ v: AUTHORITY_PROTOCOL, t: 'ok', id, seq } as const);
    if (ok) answers.set(peer, this.withAnswer(peer, ok));
    const hash = this.hashOf(next);
    const act = { v: AUTHORITY_PROTOCOL, t: 'act', seq, seat, kind, action, meta, hash } as const;
    if (!this.room.fits(act, this.channelName)) return 'too large';
    if (!this.commitHost(next, seq, seats, answers)) {
      this.events.emit('storage-error');
      return null;
    }
    // Notify the previous occupants (including a departing guest). A new occupant starts with a
    // welcome. Finish all sends before a synchronous state listener can act or release the seat.
    const recipients = this.seatOf;
    this.seatOf = seats;
    this.answered = answers;
    this._state = next;
    this.seq = seq;
    if (kind === 'leave') {
      const join = this.joins.get(peer);
      if (join) join.released = true;
    }
    for (const p of recipients.keys()) {
      if (p !== this.room.peerId) this.send(p, act);
    }
    if (kind === 'join') this.send(peer, { v: AUTHORITY_PROTOCOL, t: 'welcome', seat, seq, state: next });
    if (ok) this.send(peer, ok);
    this.events.emit('state', next, { seq, seat, kind, action: action as A });
    return seq;
  }

  private withAnswer(peer: PeerId, answer: Extract<Msg<S, A>, { t: 'ok' | 'rej' }>): Map<string, Msg<S, A>> {
    const memo = new Map(this.answered.get(peer));
    memo.set(answer.id, answer);
    if (memo.size > MEMO_LIMIT) memo.delete(memo.keys().next().value!);
    return memo;
  }

  private applyHost(peer: PeerId, seat: number, action: A, requestId?: string): number | string | null {
    try {
      if (this.engine.validateAction && !this.engine.validateAction(action)) return 'invalid';
    } catch {
      return 'invalid';
    }
    let next: S | null | string;
    try {
      next = this.engine.apply(cloneJson(this._state as S), seat, action);
    } catch (error) {
      next = `error: ${String(error)}`;
    }
    if (next === null) return 'rejected';
    if (typeof next === 'string') return next;
    return this.commitAct(peer, seat, 'act', action, next, undefined, requestId);
  }

  private onJoin(peer: PeerId, meta: Record<string, unknown>, attempt = ''): void {
    // Legacy guests without an attempt id have one attempt per connection.
    if (typeof attempt !== 'string' || attempt.length > 32) return;
    const previous = this.joins.get(peer);
    if (previous?.released && previous.attempt === attempt) return;
    this.joins.set(peer, { attempt, released: false });
    let seat = this.seatOf.get(peer);
    if (seat === undefined) {
      const taken = new Set(this.seatOf.values());
      if (taken.size >= this.maxSeats) {
        this.send(peer, { v: AUTHORITY_PROTOCOL, t: 'full' });
        return;
      }
      seat = 0;
      while (taken.has(seat)) seat++;
      const next = this.engine.join ? this.engine.join(cloneJson(this._state as S), seat, meta) : (this._state as S);
      this.commitAct(peer, seat, 'join', null, next, meta);
      return;
    }
    this.send(peer, { v: AUTHORITY_PROTOCOL, t: 'welcome', seat, seq: this.seq, state: this._state as S });
  }

  private onRequest(peer: PeerId, id: string, action: A): void {
    const seat = this.seatOf.get(peer);
    if (seat === undefined) return this.send(peer, { v: AUTHORITY_PROTOCOL, t: 'rej', id, reason: 'no seat' });
    const prev = this.answered.get(peer)?.get(id);
    if (prev) return this.send(peer, prev);
    const r = this.applyHost(peer, seat, action, id);
    if (typeof r === 'number') return; // already answered by commitAct
    const answer: Msg<S, A> = { v: AUTHORITY_PROTOCOL, t: 'rej', id, reason: r ?? 'storage' };
    if (!this.room.fits(answer, this.channelName)) answer.reason = 'too large';
    if (this.seatOf.has(peer)) this.answered.set(peer, this.withAnswer(peer, answer));
    this.send(peer, answer);
  }

  // ---------------------------------------------------------------- guest side

  private persistGuest(): void {
    this.journalSeat?.save({
      v: 1, code: this.room.code, role: 'guest', seq: this.seq, state: this._state,
      seats: this.mySeat === null ? {} : { [this.room.peerId]: this.mySeat }, host: this.hostPeer,
    });
  }

  private clearSeat(): void {
    this.awaitingWelcome = false;
    this.mySeat = null;
    this._state = null;
    this.seq = 0;
    this.buffered.clear();
    this.gapSince = 0;
    this.outstanding.clear();
    this.persistGuest();
    this.events.emit('released');
  }

  private onPeer(peer: PeerId): void {
    if (this.isHost) {
      this.joins.delete(peer);
      this.heartbeat(peer);
      return;
    }
    if (peer === this.hostPeer) {
      if (this.released) this.joinAttempt = undefined;
      this.released = false;
      this.requestJoin(true);
    }
  }

  private requestJoin(force = false): void {
    if (!this.hostPeer || this.released) return;
    const now = this.clock.now();
    if (!force && now - this.joinAt < (now - this.fullAt < 30_000 ? 10_000 : 2000)) return;
    this.joinAt = now;
    this.awaitingWelcome = true;
    this.joinAttempt ??= randomHex(8);
    this.send(this.hostPeer, { v: AUTHORITY_PROTOCOL, t: 'join', meta: this.meta, attempt: this.joinAttempt });
  }

  private setState(state: S, seq: number, info: { seat: number; kind: 'join' | 'leave' | 'act' | 'snapshot'; action?: A }): void {
    this._state = state;
    this.seq = seq;
    this.persistGuest();
    this.events.emit('state', state, { seq, ...info });
  }

  private applyGuest(m: Extract<Msg<S, A>, { t: 'act' }>): boolean {
    const base = cloneJson(this._state) as S;
    let next: S | null | string;
    try {
      if (m.kind === 'join') next = this.engine.join ? this.engine.join(base, m.seat, m.meta ?? {}) : base;
      else if (m.kind === 'leave') next = this.engine.leave ? this.engine.leave(base, m.seat) : base;
      else next = this.engine.apply(base, m.seat, m.action as A);
    } catch {
      next = null;
    }
    if (next === null || typeof next === 'string' || this.hashOf(next) !== m.hash) {
      this.events.emit('desync', { seq: m.seq });
      this.want(true);
      return false;
    }
    this.setState(next, m.seq, { seat: m.seat, kind: m.kind, action: m.action as A });
    return true;
  }

  private want(force = false): void {
    if (!this.hostPeer) return;
    const now = this.clock.now();
    if (!force && now - this.wantAt < 1000) return;
    this.wantAt = now;
    this.send(this.hostPeer, { v: AUTHORITY_PROTOCOL, t: 'want', seq: this.seq });
  }

  private drainBuffer(): void {
    for (;;) {
      const next = this.buffered.get(this.seq + 1);
      if (!next) break;
      this.buffered.delete(next.seq);
      if (!this.applyGuest(next)) {
        this.buffered.clear();
        break;
      }
    }
    for (const k of this.buffered.keys()) if (k <= this.seq) this.buffered.delete(k);
    this.gapSince = this.buffered.size ? this.gapSince || this.clock.now() : 0;
  }

  // ---------------------------------------------------------------- receive

  private receive(peer: PeerId, raw: unknown): void {
    if (this.destroyed || !isRecord(raw) || raw.v !== AUTHORITY_PROTOCOL || typeof raw.t !== 'string') return;
    const m = raw as unknown as Msg<S, A>;
    if (this.isHost) {
      switch (m.t) {
        case 'join':
          return this.onJoin(peer, isRecord(m.meta) ? m.meta : {}, m.attempt);
        case 'req':
          if (typeof m.id === 'string' && m.id.length <= 32) this.onRequest(peer, m.id, m.action);
          return;
        case 'want':
          if (this.seatOf.has(peer)) this.send(peer, { v: AUTHORITY_PROTOCOL, t: 'snap', seq: this.seq, state: this._state as S });
          else if (this.seatOf.size >= this.maxSeats) this.send(peer, { v: AUTHORITY_PROTOCOL, t: 'full' });
          return;
        default:
          return;
      }
    }
    // guest
    if (!validHostMessage(m)) return;
    if (m.t === 'host') {
      if (this.hostPeer === null && (!this.hostPin || peer.startsWith(this.hostPin))) {
        this.hostPeer = peer;
        this.persistGuest();
      }
      if (peer !== this.hostPeer) return;
      this.hostSeen = this.clock.now();
      if (!this.hostOnline) {
        this.hostOnline = true;
        this.events.emit('host', { peer, online: true });
      }
      if (this.mySeat === null) this.requestJoin();
      else if (m.seq > this.seq || (m.seq === this.seq && this._state !== null && this.hashOf(this._state) !== m.hash)) this.want();
      else if (m.seq < this.seq) this.want(); // the host restarted from an older save
      return;
    }
    if (peer !== this.hostPeer) return;
    this.hostSeen = this.clock.now();
    switch (m.t) {
      case 'welcome':
        this.awaitingWelcome = false;
        this.fullAt = 0;
        this.mySeat = m.seat;
        this.buffered.clear();
        this.setState(m.state, m.seq, { seat: m.seat, kind: 'snapshot' });
        this.events.emit('seat', m.seat);
        this.drainBuffer();
        return;
      case 'full':
        if (this.mySeat !== null) this.clearSeat();
        if (!this.fullAt) this.events.emit('full');
        this.fullAt = this.clock.now();
        return;
      case 'snap':
        if (this.mySeat === null) return;
        this.buffered.clear();
        this.setState(m.state, m.seq, { seat: -1, kind: 'snapshot' });
        return;
      case 'act':
        if (this._state === null || m.seq <= this.seq) return;
        if (m.kind === 'leave' && m.seat === this.mySeat) {
          this.released = true;
          this.clearSeat();
          return;
        }
        this.buffered.set(m.seq, m);
        if (this.buffered.size > 500) {
          this.buffered.clear();
          this.want(true);
          return;
        }
        this.drainBuffer();
        return;
      case 'ok':
        if (this.outstanding.delete(m.id)) this.events.emit('accepted', { id: m.id, seq: m.seq });
        return;
      case 'rej':
        if (this.outstanding.delete(m.id)) this.events.emit('rejected', { id: m.id, reason: m.reason });
        return;
      default:
        return;
    }
  }

  // ---------------------------------------------------------------- timer

  private lastBeat = 0;

  private tick(): void {
    const now = this.clock.now();
    if (this.isHost) {
      if (now - this.lastBeat >= this.heartbeatMs) {
        this.lastBeat = now;
        this.heartbeat();
      }
      return;
    }
    if (this.hostOnline && now - this.hostSeen > this.heartbeatMs * 4) {
      this.hostOnline = false;
      this.events.emit('host', { peer: this.hostPeer, online: false });
    }
    // The guest journal is only a cache: a rejoin or its welcome can be refused by a full queue.
    if (this.hostPeer && (this.mySeat === null || this.awaitingWelcome)) this.requestJoin();
    if (this.buffered.size && now - this.gapSince > 800) this.want();
    // Only retry within the host's per-seat answer window.
    for (const [id, o] of this.outstanding) {
      if (now - o.at < 5000 || !this.hostPeer) continue;
      o.at = now;
      this.send(this.hostPeer, { v: AUTHORITY_PROTOCOL, t: 'req', id, action: o.action });
    }
  }

  on<K extends keyof AuthorityEvents<S, A>>(event: K, listener: (...args: AuthorityEvents<S, A>[K]) => void) {
    return this.events.on(event, listener);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.outstanding.clear();
    this.buffered.clear();
    this.clock.clearInterval(this.timer);
    for (const off of this.offs) off();
    this.offs = [];
  }
}
