/**
 * A relay path over public MQTT brokers (MQTT 3.1.1 over secure WebSocket). Brokers are a different
 * kind of infrastructure than Nostr relays (big hosted services, port 8084/8884/8081), so the two
 * relay families rarely fail together.
 *
 * Topics: `hostless/1/<room topic>` for room-wide frames and `hostless/1/<peer topic>` for each
 * peer, both derived from the room's public topic. Payloads are the already-encrypted frames.
 * The path connects to every broker, subscribes on each, publishes each frame on `fanout` brokers in
 * rotation, and reconnects with backoff. Ported in spirit from influence-web `mqttRelay.ts`, but as a
 * datagram path (ordering and reliability are the link layer's job).
 */
import { Emitter } from '../util/emitter.js';
import { backoff } from '../util/backoff.js';
import { randomHex } from '../util/bytes.js';
import { netlog } from '../util/log.js';
import { defaultWsFactory, type WsFactory } from '../nostr/socket.js';
import { subTopic } from '../room/secrets.js';
import type { PeerId } from '../identity.js';
import type { Path, PathContext, PathEvents, PathFactory } from './types.js';
import { MqttClient } from './mqtt-client.js';
import { DEFAULT_MQTT_BROKERS } from './defaults.js';

export interface MqttPathOptions {
  brokers?: readonly string[];
  name?: string;
  /** Brokers per frame (default 2), rotated separately for each peer and the room. */
  fanout?: number;
  maxFrame?: number;
  /** MQTT keepalive in seconds (default 30). Zero disables pings and missing-PINGRESP detection. */
  keepaliveS?: number;
  connectTimeoutMs?: number;
  ws?: WsFactory;
}

interface Route {
  topic: string;
  turn: number;
}

interface BrokerConn {
  url: string;
  client: MqttClient | null;
  up: boolean;
  fails: number;
  timer: unknown;
  everUp: boolean;
  lastError: string | null;
  sent: number;
}

export class MqttPath implements Path {
  readonly kind = 'mqtt' as const;
  readonly direct = false;
  readonly name: string;
  readonly maxFrame: number;
  readonly events = new Emitter<PathEvents>();
  private conns: BrokerConn[];
  private room: Route;
  private myTopic: string;
  private peers = new Map<PeerId, Route>();
  private closed = false;
  private wasUp = false;
  private ws: WsFactory;
  private fanout: number;
  private failTimer: unknown;

  constructor(
    private ctx: PathContext,
    private o: MqttPathOptions = {},
  ) {
    this.name = o.name ?? 'mqtt';
    this.maxFrame = o.maxFrame ?? 8192;
    this.ws = o.ws ?? defaultWsFactory;
    this.fanout = Math.max(1, Math.floor(o.fanout ?? 2) || 1);
    this.room = { topic: `hostless/1/${subTopic(ctx.secrets.topic, 'mqtt-room')}`, turn: 0 };
    this.myTopic = this.routeOf(ctx.self).topic;
    this.conns = [...new Set(o.brokers ?? DEFAULT_MQTT_BROKERS)].map((url) => ({ url, client: null, up: false, fails: 0, timer: null, everUp: false, lastError: null, sent: 0 }));
    for (const c of this.conns) this.connect(c);
    this.failTimer = ctx.clock.setTimeout(() => {
      if (!this.closed && !this.conns.some((c) => c.everUp)) this.events.emit('error', 'unreachable', 'no MQTT broker is reachable');
    }, o.connectTimeoutMs ?? 12_000);
  }

  private routeOf(peer: PeerId): Route {
    let route = this.peers.get(peer);
    if (!route) {
      route = { topic: `hostless/1/${subTopic(this.ctx.secrets.topic, `mqtt-peer:${peer}`)}`, turn: 0 };
      this.peers.set(peer, route);
      if (this.peers.size > Math.max(256, this.ctx.maxPeers)) this.peers.delete(this.peers.keys().next().value!);
    }
    return route;
  }

  get up(): boolean {
    return this.conns.some((c) => c.up);
  }

  reachable(): boolean {
    return this.up;
  }

  bind(): void {}

  status(): Record<string, unknown> {
    return { brokers: this.conns.map((c) => ({ url: c.url, up: c.up, error: c.lastError, sent: c.sent })) };
  }

  private connect(c: BrokerConn): void {
    if (this.closed) return;
    const client = new MqttClient(c.url, {
      clientId: `hl${randomHex(8, this.ctx.random)}`,
      ws: this.ws,
      clock: this.ctx.clock,
      keepaliveS: this.o.keepaliveS ?? 30,
      connectTimeoutMs: this.o.connectTimeoutMs ?? 10_000,
    });
    c.client = client;
    client.events.on('connect', () => {
      if (c.client !== client) return;
      client.subscribe([this.room.topic, this.myTopic]);
    });
    client.events.on('subscribed', () => {
      if (c.client !== client) return;
      c.up = true;
      c.everUp = true;
      c.fails = 0;
      c.lastError = null;
      this.changed();
    });
    client.events.on('message', (topic, payload) => {
      if (c.client !== client || (topic !== this.room.topic && topic !== this.myTopic)) return;
      if (payload.length > this.maxFrame) return;
      this.events.emit('frame', payload.slice(), null);
    });
    client.events.on('close', (reason) => {
      if (c.client !== client) return;
      netlog('mqtt-close', { broker: c.url, reason });
      c.client = null;
      c.up = false;
      c.lastError = reason;
      this.changed();
      if (this.closed) return;
      c.timer = this.ctx.clock.setTimeout(() => {
        c.timer = null;
        this.connect(c);
      }, backoff(c.fails++));
    });
  }

  private changed(): void {
    const up = this.up;
    if (up === this.wasUp) return;
    this.wasUp = up;
    this.events.emit(up ? 'up' : 'down');
  }

  send(to: PeerId | null, frame: Uint8Array): boolean {
    if (this.closed) return false;
    if (frame.length > this.maxFrame) throw new Error(`mqtt path: frame ${frame.length} > ${this.maxFrame}`);
    const live = this.conns.filter((c) => c.up && c.client);
    if (!live.length) return false;
    // Interleaved traffic for another peer must not pin all retries to the same broker.
    const route = to === null ? this.room : this.routeOf(to);
    const n = Math.min(live.length, this.fanout);
    let ok = false;
    for (let i = 0; i < n; i++) {
      const c = live[(route.turn + i) % live.length];
      c.sent++;
      ok = c.client?.publish(route.topic, frame) || ok;
    }
    route.turn = (route.turn + n) % live.length;
    return ok;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ctx.clock.clearTimeout(this.failTimer);
    for (const c of this.conns) {
      if (c.timer !== null) this.ctx.clock.clearTimeout(c.timer);
      const client = c.client;
      c.client = null;
      client?.end();
      c.up = false;
    }
    this.events.emit('down');
  }
}

export function mqttPath(options: MqttPathOptions = {}): PathFactory {
  return (ctx) => new MqttPath(ctx, options);
}
