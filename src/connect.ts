/**
 * The batteries-included entry points: `joinRoom` with every default path, and one-call sessions
 * (`createTurnMatch`, `createReplica`, `createHostAuthority`) that open the seat, the room and the
 * mailbox for you.
 */
import { joinRoom as joinRoomCore, type JoinOptions, type Room } from './room/room.js';
import type { Path, PathFactory } from './paths/types.js';
import { directPath, type DirectPathOptions } from './paths/direct.js';
import { nostrPath, type NostrPathOptions } from './paths/nostr.js';
import { mqttPath, type MqttPathOptions } from './paths/mqtt.js';
import { broadcastPath } from './paths/broadcast.js';
import { HostlessError } from './error.js';
import { listSeats, openSeat, type Seat } from './storage/seats.js';
import type { StorageLike } from './storage/kv.js';
import type { LockManagerLike } from './storage/locks.js';
import { Mailbox } from './mailbox.js';
import { TurnMatch, type TurnEngine, type TurnJournal, type TurnMatchOptions } from './sessions/turn-match.js';
import { Replica, type ReplicaJournal, type ReplicaOptions } from './sessions/replica.js';
import { HostAuthority, type AuthorityEngine, type HostJournal, type HostAuthorityOptions } from './sessions/host-authority.js';

export type PathName = 'direct' | 'nostr' | 'mqtt' | 'broadcast';
export type PathSpec = PathName | PathFactory | Path;

export const DEFAULT_PATHS: readonly PathName[] = Object.freeze(['broadcast', 'direct', 'nostr', 'mqtt']);

export interface ConnectOptions extends Omit<JoinOptions, 'paths'> {
  /** default: broadcast (same-browser tabs), direct (WebRTC), nostr, mqtt */
  paths?: PathSpec[];
  direct?: DirectPathOptions;
  nostr?: NostrPathOptions;
  mqtt?: MqttPathOptions;
}

export function resolvePaths(opts: Pick<ConnectOptions, 'paths' | 'direct' | 'nostr' | 'mqtt'>): Array<PathFactory | Path> {
  return (opts.paths ?? DEFAULT_PATHS).map((p) => {
    switch (p) {
      case 'direct':
        return directPath(opts.direct);
      case 'nostr':
        return nostrPath(opts.nostr);
      case 'mqtt':
        return mqttPath(opts.mqtt);
      case 'broadcast':
        return broadcastPath();
      default:
        return p;
    }
  });
}

/** Join a room over every default path (or the ones you list). */
export function joinRoom(opts: ConnectOptions): Promise<Room> {
  return joinRoomCore({ ...opts, paths: resolvePaths(opts) });
}

export { HostlessError } from './error.js';

export interface SavedRoleOptions {
  session?: 'turn' | 'authority';
  storage?: StorageLike | null;
  /** Restrict a saved host to the identity named in this invitation. */
  host?: string | null;
}

/** Find an existing local role, without opening a room or locking a seat. Pass the host hint to the factory too. */
export function savedRole(appId: string, code: string, { session = 'turn', storage, host }: SavedRoleOptions = {}): 'host' | 'guest' | null {
  const prefix = session === 'authority' ? 'authority:' : '';
  const seats = listSeats(appId, storage).filter((seat) => seat.room === code);
  if (seats.some((s) => s.role === `${prefix}host` && (!host || s.peerId.startsWith(host.toLowerCase())))) return 'host';
  return seats.some((s) => s.role === `${prefix}guest`) ? 'guest' : null;
}

export interface SessionOptions extends Omit<ConnectOptions, 'identity'> {
  /** keep the seat (identity + journal) in localStorage so a reload resumes; default true */
  persist?: boolean;
  storage?: StorageLike | null;
  locks?: LockManagerLike | null;
}

export type Hosted<T> = T & {
  readonly room: Room;
  readonly seat: Seat<unknown> | null;
  /** leave the session and the room, and release the seat */
  close(): Promise<void>;
};

async function openSession<J, T extends { destroy(): void }>(
  opts: SessionOptions & { host?: string | null }, role: string, create: (room: Room, seat: Seat<J> | null) => T,
  leave: (session: T) => void | Promise<void> = (session) => session.destroy(),
): Promise<Hosted<T>> {
  let seat: Seat<J> | null = null;
  const expectedPeer = role === 'host' || role === 'authority:host' ? opts.host ?? undefined : undefined;
  if (expectedPeer && opts.persist === false) throw new HostlessError('host-mismatch', 'host recovery requires a saved seat');
  if (opts.persist !== false) {
    seat = await openSeat<J>({ app: opts.app.id, room: opts.code, role, storage: opts.storage, locks: opts.locks,
      protocol: opts.app.protocol, expectedPeer,
      now: opts.clock && (() => opts.clock!.now()) });
    if (!seat) throw new HostlessError('seat-busy', 'this seat is open in another tab');
  }
  let room: Room | undefined;
  try {
    room = await joinRoom({ ...opts, identity: seat?.identity });
    const session = create(room, seat);
    const active = room;
    let closing: Promise<void> | undefined;
    const close = async () => {
      try {
        await leave(session);
      } finally {
        try { await active.leave(); } finally { await seat?.release(); }
      }
    };
    const closeOnce = () => {
      if (!closing) {
        // Install the promise before leave() can emit a synchronous stop event.
        let complete!: (result: Promise<void>) => void;
        closing = new Promise<void>((resolve) => { complete = resolve; });
        complete(close());
      }
      return closing;
    };
    return Object.assign(session, { room, seat, close: closeOnce });
  } catch (error) {
    try { await room?.leave(); } finally { await seat?.release(); }
    throw error;
  }
}

// Capture routing and journal identity before an async seat lock or path factory yields.
function snapshot<T extends SessionOptions>(o: T): T {
  return { ...o, app: { ...o.app }, paths: o.paths?.slice() };
}

export interface TurnMatchSetup<S, M, L> extends SessionOptions,
  Pick<TurnMatchOptions<S, M, L>, 'channel' | 'silentMs' | 'reconnectMs' | 'headMs'> {
  engine: TurnEngine<S, M, L>;
  role: 'host' | 'guest';
  seats?: number;
  /** leave finished histories in the Nostr mailbox; default true */
  mailbox?: boolean;
  mailboxRelays?: readonly string[];
  /** Pin a guest's host or require a matching saved host identity (`parseHostHint(location.href)`). */
  host?: string | null;
}

/** Open the seat, join the room and start a TurnMatch in one call. */
export async function createTurnMatch<S, M = unknown, L = unknown>(o: TurnMatchSetup<S, M, L>): Promise<Hosted<TurnMatch<S, M, L>>> {
  o = snapshot(o);
  const maxPeers = o.maxPeers ?? Math.max(8, o.seats ?? 2);
  if (maxPeers < (o.seats ?? 2)) throw new RangeError('hostless: maxPeers is smaller than seats');
  return openSession<TurnJournal, TurnMatch<S, M, L>>({ ...o, maxPeers }, o.role, (room, seat) => {
    const mailbox = o.mailbox === false ? null : new Mailbox({
      secrets: room.secrets, identity: room.identity, relays: o.mailboxRelays, ws: o.nostr?.ws,
      now: o.clock && (() => o.clock!.now()), random: o.random,
    });
    return new TurnMatch({ ...o, room, seat, mailbox });
  }, (match) => { match.leave(); return match.flushMailbox(); });
}

export interface ReplicaSetup<T> extends SessionOptions,
  Pick<ReplicaOptions<T>, 'doc' | 'validate' | 'channel' | 'syncMs' | 'batchMs' | 'maxOps' | 'journalOthers'> {}

export async function createReplica<T = unknown>(o: ReplicaSetup<T>): Promise<Hosted<Replica<T>>> {
  o = snapshot(o);
  return openSession<ReplicaJournal<T>, Replica<T>>(o, `replica:${o.doc ?? 'main'}`, (room, seat) =>
    new Replica<T>({ ...o, room, seat }));
}

export interface AuthoritySetup<S, A> extends SessionOptions, Pick<HostAuthorityOptions<S, A>, 'channel' | 'heartbeatMs'> {
  engine: AuthorityEngine<S, A>;
  role: 'host' | 'guest';
  maxSeats?: number;
  /** Pin a guest's host or require a matching saved host identity. */
  host?: string | null;
}

export async function createHostAuthority<S, A = unknown>(o: AuthoritySetup<S, A>): Promise<Hosted<HostAuthority<S, A>>> {
  o = snapshot(o);
  const maxPeers = o.maxPeers ?? Math.max(8, o.maxSeats ?? 16);
  return openSession<HostJournal<S>, HostAuthority<S, A>>({ ...o, maxPeers }, `authority:${o.role}`, (room, seat) =>
    new HostAuthority({ ...o, room, seat, host: o.host ?? undefined }));
}
