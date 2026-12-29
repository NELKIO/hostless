/**
 * One-shot relay requests (publish one event, run one query) over short-lived sockets, on many relays
 * in parallel. Used for stored data: mailbox finals, device sync documents, public statistics.
 * Ported from the locator's sync.js (`talk`, `publishEvent`, `queryRelays`).
 */
import { defaultWsFactory, type WsFactory } from './socket.js';
import type { NostrEvent } from './event.js';
import { utf8 } from '../util/bytes.js';
import { stableJson } from '../util/stable-json.js';

export interface PoolOptions {
  relays: readonly string[];
  ws?: WsFactory;
  timeoutMs?: number;
  /** frames larger than this end the request on that relay */
  maxFrame?: number;
  /** Query only: cumulative UTF-8 text bytes per relay, including EOSE (default 8 MiB). */
  maxResponseBytes?: number;
  /** Query only: matching EVENT frames per relay before deduplication (default 5000, capped by filter.limit). */
  maxEvents?: number;
}

export type Filter = Record<string, unknown>;

interface TalkResult {
  url: string;
  ok: boolean;
  got: unknown[];
  message?: string;
}

function talk(
  ws: WsFactory,
  url: string,
  request: unknown,
  finished: (reply: unknown[], got: unknown[]) => boolean | undefined | { ok: boolean; message?: string },
  timeoutMs: number,
  maxFrame: number,
  remainingBytes?: number,
): Promise<TalkResult> {
  return new Promise((resolve) => {
    const got: unknown[] = [];
    let socket: ReturnType<WsFactory> | null = null;
    let done = false;
    const end = (ok: boolean, message?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {
        /* already closed */
      }
      resolve({ url, ok, got, message });
    };
    const timer = setTimeout(() => end(false, 'timeout'), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    try {
      socket = ws(url);
    } catch (error) {
      end(false, String(error));
      return;
    }
    socket.onopen = () => {
      try {
        socket!.send(JSON.stringify(request));
      } catch (error) {
        end(false, String(error));
      }
    };
    socket.onerror = () => end(false, 'error');
    socket.onclose = () => end(false, 'closed');
    socket.onmessage = ({ data }) => {
      if (done || typeof data !== 'string') return;
      if (data.length > maxFrame) {
        end(false, 'frame too large');
        return;
      }
      if (remainingBytes !== undefined) {
        remainingBytes -= utf8(data).length;
        if (remainingBytes < 0) {
          end(false, 'response too large');
          return;
        }
      }
      let reply: unknown;
      try {
        reply = JSON.parse(data);
      } catch {
        return;
      }
      if (!Array.isArray(reply)) return;
      const verdict = finished(reply, got);
      if (verdict === undefined) return;
      if (typeof verdict === 'boolean') end(verdict);
      else end(verdict.ok, verdict.message);
    };
  });
}

export interface PublishResult {
  /** relays that confirmed with OK true */
  accepted: number;
  replies: Array<{ url: string; ok: boolean; message?: string }>;
}

/** Publish on every relay; resolves once each relay answered or timed out. */
export async function publishEvent(event: NostrEvent, { relays, ws = defaultWsFactory, timeoutMs = 7000, maxFrame = 65_536 }: PoolOptions): Promise<PublishResult> {
  const replies = await Promise.all(
    [...new Set(relays)].map((url) =>
      talk(
        ws,
        url,
        ['EVENT', event],
        (reply) => {
          if (reply[0] === 'OK' && reply[1] === event.id) return { ok: reply[2] === true, message: String(reply[3] ?? '') };
          return undefined;
        },
        timeoutMs,
        maxFrame,
      ),
    ),
  );
  return { accepted: replies.filter((r) => r.ok).length, replies: replies.map(({ url, ok, message }) => ({ url, ok, message })) };
}

export interface QueryResult {
  /** Distinct events from completed relays only; differing copies with the same id are kept. */
  events: NostrEvent[];
  /** relays that answered with EOSE */
  reachable: number;
  /** Failed relays retain their bounded prefix for verification, never as evidence of a complete read. */
  perRelay: Array<{ url: string; ok: boolean; events: NostrEvent[] }>;
}

let subCounter = 0;

/** Run one REQ per relay until EOSE. Exceeding either budget fails that relay. Callers verify events. */
export async function queryRelays(filter: Filter, {
  relays, ws = defaultWsFactory, timeoutMs = 7000, maxFrame = 2_000_000, maxResponseBytes = 8 * 1024 * 1024, maxEvents = 5000,
}: PoolOptions): Promise<QueryResult> {
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 0 || !Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 0) {
    throw new RangeError('hostless: query budgets must be non-negative safe integers');
  }
  const limit = typeof filter.limit === 'number' && Number.isSafeInteger(filter.limit) && filter.limit >= 0 ? Math.min(filter.limit, maxEvents) : maxEvents;
  const sub = `hl${(++subCounter).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const replies = await Promise.all(
    [...new Set(relays)].map((url) =>
      talk(
        ws,
        url,
        ['REQ', sub, filter],
        (reply, got) => {
          if (reply[0] === 'EVENT' && reply[1] === sub) {
            if (got.length >= limit) return false;
            got.push(reply[2]);
          }
          if ((reply[0] === 'EOSE' || reply[0] === 'CLOSED') && reply[1] === sub) return reply[0] === 'EOSE';
          return undefined;
        },
        timeoutMs,
        maxFrame,
        maxResponseBytes,
      ),
    ),
  );
  const seen = new Map<string, NostrEvent>();
  const perRelay = replies.map((r) => ({ url: r.url, ok: r.ok, events: r.got.filter(isObjectWithId) as NostrEvent[] }));
  for (const r of perRelay) {
    if (!r.ok) continue;
    for (const e of r.events) {
      try {
        seen.set(stableJson(e), e);
      } catch {
        // A relay's malformed copy (e.g. overflowing JSON number) must not spoil the whole query.
      }
    }
  }
  return { events: [...seen.values()], reachable: replies.filter((r) => r.ok).length, perRelay };
}

const isObjectWithId = (e: unknown) => !!e && typeof e === 'object' && typeof (e as { id?: unknown }).id === 'string';
