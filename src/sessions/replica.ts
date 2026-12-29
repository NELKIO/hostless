/**
 * Replica: a shared document built from an op log, for co-op and shared-state games (everyone acts
 * at once, no turns). Every op is stamped {author, seq, lamport} and SIGNED by its author, so ops can
 * be relayed by anyone and nobody can forge another player's ops.
 *
 * Delivery is causal per author (a gap is buffered until the missing ops arrive); duplicates are
 * dropped. Two views:
 *   - `op` events in delivery order, for apps whose ops commute (counters, sets, "reveal cell 12");
 *   - `ordered()` / `fold()`: a total order by (lamport, author, seq), identical on every device, for
 *     apps whose ops do not commute; `fold` recomputes from the first out-of-order insertion only.
 * Anti-entropy: each replica sends its version vector every `syncMs`; a peer answers with the ops the
 * vector lacks. When the vector exceeds the room's byte limit, sync replays one rotating batch of
 * signed ops per interval instead. Recovery can take a full pass and duplicates cost bandwidth, but
 * splitting the vector would ask for every omitted author's entire history with each fragment.
 *
 * Own ops are committed to the seat journal (with the identity that signs them) before they are sent:
 * losing the journal also loses that identity, so a sequence number can never be reused. That is the
 * fix for the hexceed co-op bug where a reloaded tab re-issued seq N for a different op and the two
 * boards diverged forever.
 */
import { Emitter } from '../util/emitter.js';
import { realClock, type Clock } from '../util/timers.js';
import { cloneJson, isRecord } from '../util/stable-json.js';
import { verifyValue, isPeerId, type PeerId } from '../identity.js';
import type { Room, RoomMessage } from '../room/room.js';
import type { Seat } from '../storage/seats.js';

export const REPLICA_PROTOCOL = 1;

export interface Op<T = unknown> {
  /** author */
  a: PeerId;
  /** author sequence, from 1 */
  n: number;
  /** lamport clock */
  l: number;
  /** author wall clock (informational) */
  at: number;
  op: T;
  sig: string;
}

export type VersionVector = Record<PeerId, number>;

export interface ReplicaJournal<T = unknown> {
  v: 1;
  code: string;
  doc: string;
  ops: Op<T>[];
}

export interface ReplicaEvents<T> {
  [event: string]: unknown[];
  op: [op: Op<T>, info: { mine: boolean }];
  change: [];
  /** An authentic op failed validation. Blocks for authors without stored ops can expire under churn. */
  invalid: [info: { author: PeerId; n: number }];
  'storage-error': [];
}

export interface ReplicaOptions<T> {
  room: Room;
  /** several documents can share one room */
  doc?: string;
  channel?: string;
  seat?: Seat<ReplicaJournal<T>> | null;
  /** shape/permission check for local and received ops */
  validate?: (op: unknown, author: PeerId) => boolean;
  clock?: Clock;
  syncMs?: number;
  /** delay before own ops are flushed (batching) */
  batchMs?: number;
  maxOps?: number;
  /** other authors' ops kept in the seat journal (a prefix per author; the rest is fetched again) */
  journalOthers?: number;
}

type Msg<T> = { v: number; t: 'ops'; doc: string; ops: Op<T>[] } | { v: number; t: 'vec'; doc: string; vec: VersionVector; reply?: boolean };

const MAX_BATCH = 150;
const MAX_INACTIVE_BLOCKS = 256;

export class Replica<T = unknown> {
  readonly events = new Emitter<ReplicaEvents<T>>();
  readonly room: Room;
  readonly doc: string;
  private channelName: string;
  private journalSeat: Seat<ReplicaJournal<T>> | null;
  private validate: (op: unknown, author: PeerId) => boolean;
  private clock: Clock;
  private o: { syncMs: number; batchMs: number; maxOps: number; journalOthers: number };
  private byAuthor = new Map<PeerId, Op<T>[]>();
  private pending = new Map<PeerId, Map<number, Op<T>>>();
  /** First authentic but invalid sequence per author. Earlier ops may still be in flight. */
  private blockedFrom = new Map<PeerId, number>();
  private inactiveBlocks = new Set<PeerId>();
  private incompleteJournal = false;
  private pendingCount = 0;
  private log: Op<T>[] = [];
  private replayCursor = 0;
  private sorted: Op<T>[] = [];
  private lamport = 0;
  private outbox: Op<T>[] = [];
  private flushTimer: unknown = null;
  private saveTimer: unknown = null;
  private foldCache: { reducer: unknown; init: unknown; count: number; state: unknown } | null = null;
  private offs: Array<() => void> = [];
  private timer: unknown;
  private destroyed = false;

  constructor(opts: ReplicaOptions<T>) {
    this.room = opts.room;
    this.doc = opts.doc ?? 'main';
    this.channelName = opts.channel ?? 'rp';
    this.journalSeat = opts.seat ?? null;
    this.validate = opts.validate ?? (() => true);
    this.clock = opts.clock ?? realClock;
    this.o = { syncMs: opts.syncMs ?? 4000, batchMs: opts.batchMs ?? 30, maxOps: opts.maxOps ?? 100_000, journalOthers: opts.journalOthers ?? 5000 };
    if (this.journalSeat && this.journalSeat.peerId !== this.room.peerId) throw new Error('hostless: the seat identity must be the room identity');
    const j = this.journalSeat?.journal;
    if (j && j.v === 1 && j.code === this.room.code && j.doc === this.doc && Array.isArray(j.ops)) {
      this.ingest(j.ops, false);
      // A damaged journal or stricter options must not let us overwrite or reissue a signed op.
      const restored = this.byAuthor.get(this.room.peerId)?.length ?? 0;
      this.incompleteJournal = j.ops.some((op) => !isPeerId(op?.a)) || j.ops.filter((op) => op.a === this.room.peerId).length !== restored;
    } else if (this.journalSeat && j !== null) {
      this.incompleteJournal = true;
    }
    const ch = this.room.channel<Msg<T>>(this.channelName);
    this.offs.push(
      ch.on((m: RoomMessage<Msg<T>>) => this.receive(m.peer, m.data)),
      this.room.on('peer-join', (p) => this.sendVec(p.id)),
      this.room.on('peer-restart', (p) => this.sendVec(p.id)),
      this.room.on('peer-back', (p) => this.sendVec(p.id)),
    );
    this.timer = this.clock.setInterval(() => this.sendVec(), this.o.syncMs);
  }

  // ---------------------------------------------------------------- queries

  /** ops in the order this replica applied them */
  ops(): Op<T>[] {
    return this.log.map(cloneJson);
  }

  /** ops in the total order shared by every replica */
  ordered(): Op<T>[] {
    return this.sorted.map(cloneJson);
  }

  get size(): number {
    return this.log.length;
  }

  vector(): VersionVector {
    const v: VersionVector = {};
    for (const [a, list] of this.byAuthor) v[a] = list.length;
    return v;
  }

  /** does `vec` hold every op this replica holds? */
  covers(vec: VersionVector): boolean {
    for (const [a, list] of this.byAuthor) if ((vec[a] ?? 0) < list.length) return false;
    return true;
  }

  /**
   * Reduce the ops in total order. Cached: a new op appended at the end costs one reducer call; an op
   * that lands earlier in the order recomputes from scratch.
   */
  fold<S>(reducer: (state: S, op: Op<T>) => S, init: S): S {
    const c = this.foldCache;
    const cached = c && c.reducer === reducer && c.init === init && c.count <= this.sorted.length;
    let state = cached ? (c.state as S) : init;
    for (let i = cached ? c.count : 0; i < this.sorted.length; i++) state = reducer(state, cloneJson(this.sorted[i]));
    this.foldCache = { reducer, init, count: this.sorted.length, state };
    return state;
  }

  // ---------------------------------------------------------------- local ops

  /** Add an op of ours. null: invalid, at capacity or unsafe to store; not applied or sent. */
  push(input: T): Op<T> | null {
    if (this.destroyed) return null;
    const me = this.room.peerId;
    if (this.incompleteJournal || this.pending.has(me) || this.blockedFrom.has(me)) {
      this.events.emit('storage-error');
      return null;
    }
    if (this.log.length + this.pendingCount >= this.o.maxOps || this.lamport >= this.o.maxOps) return null;
    let op: T;
    try {
      op = cloneJson(input);
    } catch {
      return null;
    }
    if (op === undefined || !this.valid(op, me)) return null;
    const n = (this.byAuthor.get(me)?.length ?? 0) + 1;
    const l = this.lamport + 1;
    const at = Math.trunc(this.clock.now());
    if (!Number.isSafeInteger(at)) return null;
    const stamped: Op<T> = { a: me, n, l, at, op, sig: this.room.identity.signValue({ doc: this.doc, a: me, n, l, at, op }) };
    if (!this.room.fits(this.opsMessage([stamped]), this.channelName)) return null;
    if (this.journalSeat && !this.journalSeat.commit(this.journal(stamped))) {
      this.events.emit('storage-error');
      return null;
    }
    this.accept(stamped);
    this.outbox.push(stamped);
    if (this.flushTimer === null) this.flushTimer = this.clock.setTimeout(() => this.flush(), this.o.batchMs);
    this.events.emit('op', cloneJson(stamped), { mine: true });
    if (!this.destroyed) this.events.emit('change');
    return cloneJson(stamped);
  }

  private flush(): void {
    this.flushTimer = null;
    while (this.outbox.length) this.sendBatch(this.outbox.splice(0, MAX_BATCH));
  }

  // ---------------------------------------------------------------- state

  /**
   * What the seat stores: every op of ours (they may exist nowhere else yet) and a prefix of every
   * other author's ops up to `journalOthers` in total (prefixes keep each author contiguous; the rest
   * comes back by anti-entropy). Keeps localStorage writes bounded for long sessions.
   */
  private journal(extra?: Op<T>): ReplicaJournal<T> {
    const me = this.room.peerId;
    const out: Op<T>[] = [...(this.byAuthor.get(me) ?? [])];
    if (extra) out.push(extra);
    let budget = this.o.journalOthers;
    for (const [a, list] of this.byAuthor) {
      if (a === me || budget <= 0) continue;
      const take = list.slice(0, budget);
      budget -= take.length;
      out.push(...take);
    }
    return { v: 1, code: this.room.code, doc: this.doc, ops: cloneJson(out) };
  }

  private scheduleSave(): void {
    if (!this.journalSeat || this.incompleteJournal || this.saveTimer !== null) return;
    this.saveTimer = this.clock.setTimeout(() => {
      this.saveTimer = null;
      this.journalSeat?.save(this.journal());
    }, 300);
  }

  private accept(op: Op<T>): void {
    let list = this.byAuthor.get(op.a);
    if (!list) this.byAuthor.set(op.a, (list = []));
    list.push(op);
    this.log.push(op);
    this.lamport = Math.max(this.lamport, op.l);
    // insert into the total order
    const key = (x: Op<T>) => [x.l, x.a, x.n] as const;
    const k = key(op);
    let lo = 0;
    let hi = this.sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const m = key(this.sorted[mid]);
      const less = m[0] < k[0] || (m[0] === k[0] && (m[1] < k[1] || (m[1] === k[1] && m[2] < k[2])));
      if (less) lo = mid + 1;
      else hi = mid;
    }
    this.sorted.splice(lo, 0, op);
    if (this.foldCache && lo < this.foldCache.count) this.foldCache = null;
  }

  private wellFormed(x: unknown): x is Op<T> {
    return (
      isRecord(x) &&
      isPeerId(x.a) &&
      Number.isSafeInteger(x.n) &&
      (x.n as number) >= 1 &&
      Number.isSafeInteger(x.l) &&
      (x.l as number) >= 1 &&
      Number.isSafeInteger(x.at) &&
      typeof x.sig === 'string' &&
      'op' in x
    );
  }

  private valid(op: T, author: PeerId): boolean {
    try {
      return this.validate(cloneJson(op), author);
    } catch {
      return false;
    }
  }

  /** Stored prefixes and tails already count against maxOps. Only other identities need eviction. */
  private cacheInactiveBlock(author: PeerId): void {
    if (!this.blockedFrom.has(author) || author === this.room.peerId || this.byAuthor.has(author) || this.pending.has(author)) return;
    this.inactiveBlocks.add(author);
    if (this.inactiveBlocks.size > MAX_INACTIVE_BLOCKS) {
      const oldest = this.inactiveBlocks.values().next().value!;
      this.inactiveBlocks.delete(oldest);
      this.blockedFrom.delete(oldest);
    }
  }

  /** A missing prefix has priority over a buffered tail, which anti-entropy can fetch again. */
  private evictTail(author: PeerId): void {
    for (const [a, buf] of this.pending) {
      if (a === author && this.pending.size > 1) continue;
      buf.delete(Math.max(...buf.keys()));
      this.pendingCount--;
      if (!buf.size) {
        this.pending.delete(a);
        if (a !== author) this.cacheInactiveBlock(a); // the incoming prefix keeps its own author active
      }
      return;
    }
  }

  /** Take ops from anywhere (network, journal); returns how many became applicable. */
  private ingest(list: unknown[], emit: boolean): number {
    let applied = 0;
    const deliver = (op: Op<T>) => {
      this.accept(op);
      applied++;
      if (emit) {
        // A listener can destroy this replica and immediately reopen its seat.
        this.scheduleSave();
        this.events.emit('op', cloneJson(op), { mine: op.a === this.room.peerId });
      }
    };
    for (const x of list) {
      if (this.destroyed || this.log.length >= this.o.maxOps) break;
      if (!this.wellFormed(x) || x.n >= (this.blockedFrom.get(x.a) ?? Infinity)) continue;
      // no honest op can carry a clock or a number beyond the whole log's size: one that does would
      // push every replica's Lamport clock past the safe-integer range and silence everyone after it
      if (x.l > this.o.maxOps || x.n > this.o.maxOps) continue;
      const have = this.byAuthor.get(x.a)?.length ?? 0;
      if (x.n <= have || x.n > have + 1000) continue;
      let buf = this.pending.get(x.a);
      if (buf?.has(x.n)) continue;
      const gap = x.n !== have + 1;
      const full = this.log.length + this.pendingCount >= this.o.maxOps;
      if (gap && (full || this.pendingCount >= 10_000)) continue;
      // signature first: a forged op must never get a genuine author blocked
      if (!verifyValue(x.a, { doc: this.doc, a: x.a, n: x.n, l: x.l, at: x.at, op: x.op }, x.sig)) continue;
      if (!this.valid(x.op, x.a)) {
        this.blockedFrom.set(x.a, x.n);
        if (buf) {
          for (const n of buf.keys()) {
            if (n >= x.n) {
              buf.delete(n);
              this.pendingCount--;
            }
          }
          if (!buf.size) this.pending.delete(x.a);
        }
        this.cacheInactiveBlock(x.a);
        if (emit) this.events.emit('invalid', { author: x.a, n: x.n });
        continue;
      }
      // Other room listeners (or the journal owner) still hold the received object.
      const op = { a: x.a, n: x.n, l: x.l, at: x.at, op: cloneJson(x.op), sig: x.sig };
      this.inactiveBlocks.delete(x.a);
      if (gap) {
        if (!buf) this.pending.set(x.a, (buf = new Map()));
        buf.set(x.n, op);
        this.pendingCount++;
        continue;
      }
      // Advance the prefix as we go: even a long journal only needs the gap window for holes.
      if (full) this.evictTail(x.a);
      deliver(op);
      if (buf) {
        for (let next = x.n + 1; !this.destroyed && buf.has(next); next++) {
          const pending = buf.get(next)!;
          buf.delete(next);
          this.pendingCount--;
          deliver(pending);
        }
        if (!buf.size) this.pending.delete(x.a);
      }
    }
    return applied;
  }

  /** ops wait for a missing earlier op of their author */
  get hasGaps(): boolean {
    return this.pending.size > 0;
  }

  // ---------------------------------------------------------------- network

  private opsMessage(ops: Op<T>[]): Msg<T> {
    return { v: REPLICA_PROTOCOL, t: 'ops', doc: this.doc, ops };
  }

  private sendBatch(ops: Op<T>[], peer?: PeerId): void {
    const msg = this.opsMessage(ops);
    if (!this.room.fits(msg, this.channelName)) {
      if (ops.length === 1) return; // a restored op from a room with a larger byte limit
      const mid = ops.length >> 1;
      this.sendBatch(ops.slice(0, mid), peer);
      this.sendBatch(ops.slice(mid), peer);
      return;
    }
    if (peer) this.offerBatch(peer, ops);
    else for (const { id } of this.room.getPeers()) this.offerBatch(id, ops);
  }

  /** A byte-sized batch can still exceed one link's queue. Leave the suffix for the next sync. */
  private offerBatch(peer: PeerId, ops: Op<T>[]): number {
    while (ops.length) {
      if (this.room.send(peer, this.opsMessage(ops), { channel: this.channelName })) return ops.length;
      ops = ops.slice(0, ops.length >> 1);
    }
    return 0;
  }

  private sendVec(peer?: PeerId, reply?: VersionVector): void {
    if (this.destroyed) return;
    const msg: Msg<T> = { v: REPLICA_PROTOCOL, t: 'vec', doc: this.doc, vec: this.vector(), ...(reply ? { reply: true } : {}) };
    if (!this.room.fits(msg, this.channelName)) {
      if (reply) {
        // Request only from authors the peer advertised. Never split into partial requests:
        // omitted authors would be interpreted as missing in full on every request.
        const projected: VersionVector = {};
        for (const [a, n] of Object.entries(reply)) {
          if (Number.isSafeInteger(n) && n > 0 && this.byAuthor.has(a)) projected[a] = Math.min(msg.vec[a], n);
        }
        msg.vec = projected;
        // At the byte boundary even the reply flag may not fit. The capped counts cannot
        // advertise anything new to this peer, so they won't elicit another vector.
        if (!this.room.fits(msg, this.channelName)) delete msg.reply;
      } else {
        // Only the periodic broadcast moves the cursor: joins and gaps must not skip ranges.
        if (!peer && this.log.length) this.replayBatch();
        return;
      }
    }
    if (peer) this.room.send(peer, msg, { channel: this.channelName });
    else this.room.broadcast(msg, { channel: this.channelName });
  }

  private replayBatch(): void {
    let ops = this.log.slice(this.replayCursor, this.replayCursor + MAX_BATCH);
    while (ops.length && !this.room.fits(this.opsMessage(ops), this.channelName)) ops = ops.slice(0, ops.length >> 1);
    let step = ops.length;
    if (step) {
      for (const { id } of this.room.getPeers()) step = Math.min(step, this.offerBatch(id, ops));
    }
    // Never let one full queue or an oversized restored op stall every peer.
    this.replayCursor = (this.replayCursor + (step || 1)) % this.log.length;
  }

  private receive(peer: PeerId, raw: unknown): void {
    if (this.destroyed || !isRecord(raw) || raw.v !== REPLICA_PROTOCOL || raw.doc !== this.doc) return;
    if (raw.t === 'ops' && Array.isArray(raw.ops)) {
      const hadGaps = this.hasGaps;
      const applied = this.ingest(raw.ops.slice(0, MAX_BATCH * 4), true);
      if (applied && !this.destroyed) this.events.emit('change');
      // Ask immediately on the first gap, then leave retries to the periodic sync. A reply
      // containing only duplicates must not cause another request for the very same ops.
      if (!hadGaps && this.hasGaps) this.sendVec(peer);
    } else if (raw.t === 'vec' && isRecord(raw.vec)) {
      const vec = raw.vec as VersionVector;
      // Ask first: on this ordered channel the peer must see a projected reply before it
      // learns about the omitted authors from our ops (or it would send them straight back).
      if (!raw.reply && Object.entries(vec).some(([a, n]) => Number.isSafeInteger(n) && n > (this.byAuthor.get(a)?.length ?? 0))) {
        this.sendVec(peer, vec);
      }
      const missing: Op<T>[] = [];
      for (const [a, list] of this.byAuthor) {
        const n = Number.isSafeInteger(vec[a]) ? Math.max(0, vec[a]) : 0;
        for (let k = n; k < list.length; k++) missing.push(list[k]);
      }
      for (let i = 0; i < missing.length; i += MAX_BATCH) {
        this.sendBatch(missing.slice(i, i + MAX_BATCH), peer);
      }
    }
  }

  on<K extends keyof ReplicaEvents<T>>(event: K, listener: (...args: ReplicaEvents<T>[K]) => void) {
    return this.events.on(event, listener);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.flushTimer !== null) {
      this.clock.clearTimeout(this.flushTimer);
      this.flush();
    }
    if (this.saveTimer !== null) {
      this.clock.clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.journalSeat?.save(this.journal());
    }
    this.clock.clearInterval(this.timer);
    for (const off of this.offs) off();
    this.offs = [];
  }
}
