import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { collect, world } from '../helpers.js';
import { FakeMqttNetwork, topicMatches } from '../../src/testing/fake-mqtt-broker.js';
import { mqttPath, type MqttPath } from '../../src/paths/mqtt.js';
import { encodeLength, MqttClient, packet, PacketReader, PacketType, readStr } from '../../src/paths/mqtt-client.js';
import { nostrPath } from '../../src/paths/nostr.js';
import { FakeNostrNetwork } from '../../src/testing/fake-nostr-relay.js';

const BROKERS = ['wss://b1.test/mqtt', 'wss://b2.test/mqtt'];

function setup() {
  const w = world({ media: {} });
  const fake = new FakeMqttNetwork(w.clock);
  for (const url of BROKERS) fake.add(url);
  const join = (extra: object = {}) => w.join({ paths: [mqttPath({ brokers: BROKERS, ws: fake.ws, keepaliveS: 6 })], ...extra });
  return { w, fake, join };
}

describe('mqtt codec', () => {
  it('encodes remaining lengths as varints', () => {
    expect([...encodeLength(0)]).toEqual([0]);
    expect([...encodeLength(127)]).toEqual([127]);
    expect([...encodeLength(128)]).toEqual([0x80, 1]);
    expect([...encodeLength(16_383)]).toEqual([0xff, 0x7f]);
    expect([...encodeLength(2_097_151)]).toEqual([0xff, 0xff, 0x7f]);
  });

  it('reassembles packets split or merged arbitrarily', () => {
    fc.assert(
      fc.property(fc.array(fc.uint8Array({ maxLength: 400 }), { maxLength: 8 }), fc.integer({ min: 1, max: 50 }), (bodies, cut) => {
        const stream = bodies.map((b) => packet(3, 0, b));
        const all = new Uint8Array(stream.reduce((n, s) => n + s.length, 0));
        let at = 0;
        for (const s of stream) {
          all.set(s, at);
          at += s.length;
        }
        const reader = new PacketReader();
        const got: Uint8Array[] = [];
        for (let i = 0; i < all.length; i += cut) for (const p of reader.push(all.subarray(i, i + cut))!) got.push(p.body);
        expect(got.map((b) => [...b])).toEqual(bodies.map((b) => [...b]));
      }),
    );
  });

  it('matches topic filters', () => {
    expect(topicMatches('a/b', 'a/b')).toBe(true);
    expect(topicMatches('a/+', 'a/b')).toBe(true);
    expect(topicMatches('a/#', 'a/b/c')).toBe(true);
    expect(topicMatches('a/+', 'a/b/c')).toBe(false);
    expect(topicMatches('a/b', 'a/c')).toBe(false);
  });
});

describe('mqtt path', () => {
  it('keeps the refusal code when the broker closes after CONNACK', async () => {
    const { w, fake } = setup();
    const broker = fake.get(BROKERS[0]);
    broker.behaviour.refuseCode = 5;
    const a = await w.join({ paths: [mqttPath({ brokers: [broker.url], ws: fake.ws })] });
    await w.run(100);
    expect(a.pathInfo()[0].status).toMatchObject({ brokers: [{ error: 'refused (5)' }] });
  });

  it('rejects duplicate CONNACK without leaking keepalive timers', async () => {
    const { w, fake } = setup();
    const broker = fake.get(BROKERS[0]);
    const client = new MqttClient(broker.url, { ws: fake.ws, clock: w.clock, clientId: 'test' });
    await w.run(100);
    const [conn] = broker.connections;
    conn.push(packet(PacketType.Connack, 0, Uint8Array.of(0, 0)));
    await w.run(100);
    const connected = client.connected;
    client.end();
    await w.run(100);
    expect({ connected, pending: w.clock.pending }).toEqual({ connected: false, pending: 0 });
  });

  it('reconnects when PINGRESP stops even if publishes keep arriving', async () => {
    const { w, fake } = setup();
    const broker = fake.get(BROKERS[0]);
    broker.behaviour.ignorePings = true;
    const a = await w.join({ paths: [mqttPath({ brokers: [broker.url], ws: fake.ws, keepaliveS: 1 })], aloneMs: 200 });
    await w.run(2700);
    expect(broker.stats.publishes).toBeGreaterThan(5);
    expect(a.pathInfo()[0]).toMatchObject({ up: false, status: { brokers: [{ error: 'keepalive timeout' }] } });
    broker.behaviour.ignorePings = false;
    await w.run(3000);
    expect(a.pathInfo()[0].up).toBe(true);
    expect(broker.stats.connects).toBe(2);
  });

  it.each([1, 1.5])('rotates brokers independently per recipient (fanout %s)', async (fanout) => {
    const { w, fake } = setup();
    const a = await w.join({ paths: [mqttPath({ brokers: BROKERS, ws: fake.ws, fanout })] });
    await w.run(100);
    const [path] = (a as unknown as { paths: MqttPath[] }).paths;
    const broker = fake.get(BROKERS[0]);
    const [conn] = broker.connections;
    const reader = new PacketReader();
    const topics = new Set<string>();
    const send = conn.socket.send.bind(conn.socket);
    conn.socket.send = (data) => {
      if (typeof data !== 'string') for (const p of reader.push(data)!) topics.add(readStr(p.body, 0)![0]);
      send(data);
    };
    for (let i = 0; i < 2; i++) {
      path.send('a', Uint8Array.of(i));
      path.send('b', Uint8Array.of(i));
    }
    expect(topics.size).toBe(2);
    expect(path.status().brokers).toMatchObject([{ sent: 3 }, { sent: 2 }]);
  });

  it('emits down once when closing an active MQTT path', async () => {
    const { w, join } = setup();
    const a = await join();
    await w.run(100);
    const [path] = (a as unknown as { paths: MqttPath[] }).paths;
    let downs = 0;
    path.events.on('down', () => downs++);
    path.close();
    expect(downs).toBe(1);
  });

  it('reconnects after a publish write fails with keepalive disabled', async () => {
    const { w, fake } = setup();
    const broker = fake.get(BROKERS[0]);
    const a = await w.join({ paths: [mqttPath({ brokers: [broker.url], ws: fake.ws, keepaliveS: 0 })] });
    await w.run(100);
    const [conn] = broker.connections;
    conn.socket.send = () => { throw new Error('socket write failed'); };
    await w.run(6000);
    expect(broker.stats.connects).toBe(2);
    expect(a.pathInfo()[0].up).toBe(true);
  });

  it('links two rooms over brokers only', async () => {
    const { w, join } = setup();
    const a = await join();
    const b = await join();
    const got = collect<number>(b);
    await w.run(3000);
    for (let i = 0; i < 30; i++) a.send(b.peerId, i);
    await w.run(3000);
    expect(got).toEqual(Array.from({ length: 30 }, (_, i) => i));
    expect(a.getPeer(b.peerId)?.route).toBe('relay');
  });

  it('survives a broker outage and reconnects', async () => {
    const { w, fake, join } = setup();
    const a = await join();
    const b = await join();
    const got = collect<number>(b);
    await w.run(3000);
    fake.get(BROKERS[0]).behaviour.down = true;
    fake.get(BROKERS[0]).dropConnections();
    for (let i = 0; i < 10; i++) a.send(b.peerId, i);
    await w.run(5000);
    expect(got).toHaveLength(10);
    fake.get(BROKERS[1]).behaviour.down = true;
    fake.get(BROKERS[1]).dropConnections();
    fake.get(BROKERS[0]).behaviour.down = false;
    for (let i = 10; i < 20; i++) a.send(b.peerId, i);
    await w.run(40_000);
    expect(got).toEqual(Array.from({ length: 20 }, (_, i) => i));
  });

  it('detects a half-dead broker by keepalive and moves on', async () => {
    const { w, fake, join } = setup();
    const a = await join();
    const b = await join();
    const got = collect<number>(b);
    await w.run(3000);
    // b1 freezes every existing connection (no close), b2 is fine
    fake.get(BROKERS[0]).behaviour.freezeAfterBytes = 1;
    for (const c of fake.get(BROKERS[0]).connections) c.frozen = true;
    for (let i = 0; i < 10; i++) a.send(b.peerId, i);
    await w.run(30_000);
    expect(got).toEqual(Array.from({ length: 10 }, (_, i) => i));
  });

  it('refused connections are reported and retried', async () => {
    const { w, fake, join } = setup();
    fake.get(BROKERS[0]).behaviour.refuseCode = 5;
    fake.get(BROKERS[1]).behaviour.down = true;
    const a = await join();
    const errors: string[] = [];
    a.on('path', (p) => p.error && errors.push(p.error));
    await w.run(13_000);
    expect(errors.some((e) => e.startsWith('unreachable'))).toBe(true);
    expect(fake.get(BROKERS[0]).stats.connects).toBeGreaterThan(1);
  });

  it.each([
    { problem: 'room refusal', codes: [0x80, 0] },
    { problem: 'personal refusal', codes: [0, 0x80] },
    { problem: 'missing result', codes: [0] },
    { problem: 'unexpected QoS', codes: [0, 1] },
  ])('stays down and backs off on SUBACK $problem until both subscriptions succeed', async ({ codes }) => {
    const { w, fake } = setup();
    const broker = fake.get(BROKERS[0]);
    broker.behaviour.subackCodes = codes;
    const paths = [mqttPath({ brokers: [broker.url], ws: fake.ws })];
    const a = await w.join({ paths });
    const ups: string[] = [];
    a.on('path', (p) => p.up && ups.push(p.name));
    // Two attempts: retry after 2s ±15%, then 4s ±15% rather than another 2s.
    await w.run(4900);
    expect(ups).toEqual([]);
    expect(a.pathInfo()[0].up).toBe(false);
    expect(broker.stats.connects).toBe(2);
    broker.behaviour.subackCodes = undefined;
    const b = await w.join({ paths });
    await w.run(5000);
    expect(ups).toEqual(['mqtt']);
    const got = collect<string>(a);
    expect(b.send(a.peerId, 'addressed')).toBe(true);
    await w.run(1000);
    expect(got).toEqual(['addressed']);
  });

  it('rejects a SUBACK for a different packet identifier', async () => {
    const { w, fake } = setup();
    const broker = fake.get(BROKERS[0]);
    broker.behaviour.ignoreSuback = true;
    const a = await w.join({ paths: [mqttPath({ brokers: [broker.url], ws: fake.ws })] });
    await w.run(100);
    expect(a.pathInfo()[0].up).toBe(false);
    const [conn] = broker.connections;
    conn.push(packet(PacketType.Suback, 0, new Uint8Array([0, 2, 0, 0]))); // pending id is 1
    await w.run(100);
    expect(a.pathInfo()[0]).toMatchObject({ up: false, status: { brokers: [{ error: 'invalid SUBACK' }] } });
  });

  it('times out a missing SUBACK despite PINGRESP traffic and retries', async () => {
    const { w, fake } = setup();
    const broker = fake.get(BROKERS[0]);
    broker.behaviour.ignoreSuback = true;
    const a = await w.join({ paths: [mqttPath({ brokers: [broker.url], ws: fake.ws, keepaliveS: 1, connectTimeoutMs: 2000 })] });
    await w.run(2200);
    expect(broker.stats.pings).toBeGreaterThan(0);
    expect(a.pathInfo()[0]).toMatchObject({ up: false, status: { brokers: [{ error: 'subscription timeout' }] } });
    expect(broker.connections.size).toBe(0);
    broker.behaviour.ignoreSuback = false;
    await w.run(3000);
    expect(a.pathInfo()[0].up).toBe(true);
    expect(broker.stats.connects).toBe(2);
  });

  it('disables pings and the keepalive timeout when keepalive is zero', async () => {
    const { w, fake } = setup();
    const broker = fake.get(BROKERS[0]);
    const a = await w.join({ paths: [mqttPath({ brokers: [broker.url], ws: fake.ws, keepaliveS: 0 })] });
    await w.run(10_000);
    expect(a.pathInfo()[0].up).toBe(true);
    expect(broker.stats.connects).toBe(1);
    expect(broker.stats.pings).toBe(0);
  });

  it('links peers that share different relay families and delivers large messages in order', async () => {
    const w = world({ media: {} });
    const mq = new FakeMqttNetwork(w.clock);
    const ns = new FakeNostrNetwork(w.clock);
    mq.add(BROKERS[0]);
    ns.add('wss://n1.test');
    const link = { compressAbove: Infinity };
    const a = await w.join({ link, paths: [mqttPath({ brokers: [BROKERS[0]], ws: mq.ws }), nostrPath({ relays: ['wss://n1.test'], ws: ns.ws })] });
    const b = await w.join({ link, paths: [mqttPath({ brokers: [BROKERS[0]], ws: mq.ws })] });
    const c = await w.join({ paths: [nostrPath({ relays: ['wss://n1.test'], ws: ns.ws })] });
    await w.run(5000);
    expect(a.getPeers().map((p) => p.id).sort()).toEqual([b.peerId, c.peerId].sort());
    expect(b.getPeers().map((p) => p.id)).toEqual([a.peerId]);
    expect(a.getPeer(b.peerId)?.paths).toEqual(['mqtt', 'nostr']);
    const atA = collect<string>(a);
    const atB = collect<string>(b);
    // Fits a single MQTT segment, but not a Nostr one.
    const fromA = 'a'.repeat(4096);
    const fromB = 'b'.repeat(4096);
    expect(a.send(b.peerId, fromA)).toBe(true);
    expect(a.send(b.peerId, 'after A')).toBe(true);
    expect(b.send(a.peerId, fromB)).toBe(true);
    expect(b.send(a.peerId, 'after B')).toBe(true);
    await w.run(3000);
    expect(atA).toEqual([fromB, 'after B']);
    expect(atB).toEqual([fromA, 'after A']);
    expect(a.delivered(b.peerId)).toBe(true);
    expect(b.delivered(a.peerId)).toBe(true);
  });
});
