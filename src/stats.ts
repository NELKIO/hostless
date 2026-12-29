/**
 * Public statistics of a whole game without a server: every browser publishes its own report as
 * one replaceable Nostr event (kind 30078) under a per-browser key, tagged with the app. Anyone can
 * read all reports and add them up. A browser's report replaces its previous one, so nothing is
 * counted twice; with DeviceSync, report only this device's own ledger entry (`ledger.of`), so
 * linked devices do not double count either. Ported from the locator's site-stats.js.
 *
 * Reports are public and unauthenticated as to "who" (anyone can invent browsers), so treat totals
 * as indicative, not as a leaderboard to trust.
 */
import { sha256Hex } from './crypto/hash.js';
import { generateSecret, isValidSecret, peerIdOf } from './crypto/schnorr.js';
import { fromHex, isHex, toHex } from './util/bytes.js';
import { isRecord, tryParse } from './util/stable-json.js';
import { realClock, type Clock } from './util/timers.js';
import { isEventShape, signEvent, verifyEvent, type NostrEvent } from './nostr/event.js';
import { publishEvent, queryRelays } from './nostr/pool.js';
import type { WsFactory } from './nostr/socket.js';
import { DEFAULT_STORAGE_RELAYS } from './paths/defaults.js';
import { defaultStorage, type StorageLike } from './storage/kv.js';
import { defaultLocks, tryLock, type LockManagerLike } from './storage/locks.js';

export const STATS_KIND = 30078;

/** numbers, or one level of named numbers (e.g. { wins: 3, byFighter: { fries: 2 } }) */
export type Report = Record<string, number | Record<string, number>>;

export interface Totals {
  /** browsers with a non-empty report */
  players: number;
  sums: Record<string, number>;
  maps: Record<string, Record<string, number>>;
  /** newest report time */
  updatedAt: number | null;
}

const MAX_KEYS = 200;
const MAX_REPORT_CHARS = 20_000;

export function cleanReport(x: unknown): Report | null {
  if (!isRecord(x)) return null;
  const out: Report = Object.create(null);
  let n = 0;
  for (const [k, v] of Object.entries(x)) {
    if (++n > MAX_KEYS || k.length > 64) return null;
    if (typeof v === 'number') {
      if (!Number.isFinite(v) || v < 0 || v > 1e12) return null;
      out[k] = v;
    } else if (isRecord(v)) {
      const inner: Record<string, number> = Object.create(null);
      let m = 0;
      for (const [ik, iv] of Object.entries(v)) {
        if (++m > MAX_KEYS || ik.length > 64 || typeof iv !== 'number' || !Number.isFinite(iv) || iv < 0 || iv > 1e12) return null;
        inner[ik] = iv;
      }
      out[k] = inner;
    } else return null;
  }
  return out;
}

const empty = (r: Report) => Object.values(r).every((v) => (typeof v === 'number' ? v === 0 : Object.values(v).every((x) => x === 0)));

export interface PublicStatsOptions {
  app: string;
  /** this browser's contribution right now */
  report: () => Report;
  relays?: readonly string[];
  ws?: WsFactory;
  storage?: StorageLike | null;
  /** default navigator.locks; null: no locking available */
  locks?: LockManagerLike | null;
  clock?: Clock;
  debounceMs?: number;
  timeoutMs?: number;
  /** Totals: maximum UTF-8 response bytes per relay (default 8 MiB). Over-budget relays are excluded. */
  maxResponseBytes?: number;
  /** Totals: number of reports requested and allowed per relay (default 5000). */
  maxEvents?: number;
}

export class PublicStats {
  private storage: StorageLike | null;
  private clock: Clock;
  private timer: unknown = null;
  private opening: Promise<Uint8Array | null> | null = null;
  private lastPublished: string | null = null;
  private partial: NostrEvent | null = null;
  private lastCreated = -Infinity;
  private _reachable = 0;
  readonly tag: string;
  readonly d: string;

  constructor(private o: PublicStatsOptions) {
    this.storage = o.storage === undefined ? defaultStorage() : o.storage;
    this.clock = o.clock ?? realClock;
    this.tag = sha256Hex(`hostless/1/stats/${o.app}`).slice(0, 32);
    this.d = `hostless-stats:${this.tag}`;
  }

  /** Relays that completed the last totals query (zero before the first query). */
  get reachable(): number {
    return this._reachable;
  }

  /** A failed read must never be treated as permission to replace this browser's key. */
  private async secret(): Promise<Uint8Array | null> {
    const storage = this.storage;
    if (!storage) return null;
    const k = `hostless:${this.o.app}:stats-key`;
    try {
      let saved = storage.getItem(k);
      if (saved === null) {
        const lock = await tryLock(this.o.locks === undefined ? defaultLocks() : this.o.locks, k);
        try {
          saved = storage.getItem(k);
          if (saved === null && lock.status !== 'busy') {
            storage.setItem(k, toHex(generateSecret()));
            saved = storage.getItem(k);
          }
        } finally {
          if (lock.status === 'held') await lock.release();
        }
      }
      const secret = isHex(saved, 64) ? fromHex(saved) : null;
      return secret && isValidSecret(secret) ? secret : null;
    } catch {
      return null;
    }
  }

  /** Publish this browser's report now; resolves with how many relays took it. */
  async publish(): Promise<number> {
    const report = cleanReport(this.o.report());
    if (!report || empty(report)) return 0;
    const text = JSON.stringify(report);
    if (text.length > MAX_REPORT_CHARS || text === this.lastPublished) return 0;
    this.lastPublished = null;
    // If initialization needs a lock, later calls must not get a timestamp before earlier ones.
    this.opening ??= this.secret().finally(() => { this.opening = null; });
    const secret = await this.opening;
    if (!secret) return 0;
    // Re-signing a partial publication with a later timestamp could overwrite another tab's progress.
    if (this.partial && (this.partial.content !== text || this.partial.pubkey !== peerIdOf(secret))) this.partial = null;
    const previous = this.lastCreated;
    const event = this.partial ?? signEvent(secret, {
      kind: STATS_KIND,
      created_at: Math.max(Math.floor(this.clock.now() / 1000), previous + 1),
      tags: [['d', this.d], ['t', this.tag]],
      content: text,
    });
    this.lastCreated = event.created_at;
    const res = await publishEvent(event, { relays: this.o.relays ?? DEFAULT_STORAGE_RELAYS, ws: this.o.ws, timeoutMs: this.o.timeoutMs ?? 7000 });
    // A relay can reply OK true but keep a newer version, which would still win in totals.
    const superseded = res.replies.filter((r) => r.ok && /newer|superseded/i.test(r.message ?? '')).length;
    if (event.created_at === this.lastCreated) {
      if (!res.accepted) this.lastCreated = previous;
      else if (res.accepted < res.replies.length && res.accepted > superseded) this.partial = event;
      else if (!superseded) {
        this.lastPublished = text;
        this.partial = null;
      }
    }
    return res.accepted - superseded;
  }

  /** Publish after `debounceMs` of quiet (call it after every change). */
  schedule(): void {
    if (this.timer) this.clock.clearTimeout(this.timer);
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      void this.publish().catch(() => {});
    }, this.o.debounceMs ?? 20_000);
  }

  /** Read every browser's newest valid report and add them up. */
  async totals(): Promise<Totals> {
    const maxEvents = this.o.maxEvents ?? 5000;
    const res = await queryRelays(
      { kinds: [STATS_KIND], '#t': [this.tag], limit: maxEvents },
      {
        relays: this.o.relays ?? DEFAULT_STORAGE_RELAYS,
        ws: this.o.ws,
        timeoutMs: this.o.timeoutMs ?? 7000,
        maxEvents,
        maxResponseBytes: this.o.maxResponseBytes,
      },
    );
    this._reachable = res.reachable;
    return totalOf(res.events, this.d);
  }

  stop(): void {
    if (this.timer) this.clock.clearTimeout(this.timer);
  }
}

/** The newest valid report per author, summed. */
export function totalOf(events: NostrEvent[], d: string): Totals {
  const byAuthor = new Map<string, NostrEvent[]>();
  for (const e of events) {
    if (!isEventShape(e) || e.kind !== STATS_KIND || e.content.length > MAX_REPORT_CHARS) continue;
    if (!e.tags.some((t) => t[0] === 'd' && t[1] === d)) continue;
    const list = byAuthor.get(e.pubkey);
    if (list) list.push(e);
    else byAuthor.set(e.pubkey, [e]);
  }
  const out: Totals = { players: 0, sums: Object.create(null), maps: Object.create(null), updatedAt: null };
  for (const list of byAuthor.values()) {
    list.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
    for (const e of list) {
      if (!verifyEvent(e)) continue;
      const report = cleanReport(tryParse(e.content));
      if (!report) continue;
      if (empty(report)) break;
      out.players++;
      out.updatedAt = Math.max(out.updatedAt ?? 0, e.created_at * 1000);
      for (const [k, v] of Object.entries(report)) {
        if (typeof v === 'number') out.sums[k] = (out.sums[k] ?? 0) + v;
        else {
          const m = (out.maps[k] ??= Object.create(null));
          for (const [ik, iv] of Object.entries(v)) m[ik] = (m[ik] ?? 0) + iv;
        }
      }
      break;
    }
  }
  return out;
}

/** The `n` largest entries of a summed map, e.g. the most played fighters. */
export function top(map: Record<string, number> = {}, n = 3): Array<{ key: string; value: number }> {
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, n)
    .map(([key, value]) => ({ key, value }));
}

export function createPublicStats(opts: PublicStatsOptions): PublicStats {
  return new PublicStats(opts);
}
