import { describe, expect, it, vi } from 'vitest';
import { checkMqttBroker, checkNetwork, checkNostrRelay, classifyNat, gatherCandidates } from '../../src/diag/check.js';
import { FakeNostrNetwork } from '../../src/testing/fake-nostr-relay.js';
import { FakeMqttNetwork } from '../../src/testing/fake-mqtt-broker.js';
import { createTurnMatch, createReplica, HostlessError } from '../../src/connect.js';
import { MemoryStorage } from '../../src/storage/kv.js';
import { MemoryLocks } from '../../src/storage/locks.js';
import { MemoryNetwork } from '../../src/testing/memory-network.js';
import { realClock } from '../../src/util/timers.js';
import { roomSecrets } from '../../src/room/secrets.js';
import { ticTacToe, firstFree } from '../engines.js';
import type { WsFactory } from '../../src/nostr/socket.js';

describe('network check', () => {
  it('echoes through healthy relays and reports broken ones', async () => {
    const nostr = new FakeNostrNetwork();
    nostr.add('wss://ok.test', { latency: 1 });
    nostr.add('wss://refuse.test', { latency: 1, refuse: 'blocked: no' });
    const ok = await checkNostrRelay('wss://ok.test', nostr.ws, 3000);
    expect(ok).toMatchObject({ ok: true, error: null });
    expect(ok.echoMs).not.toBeNull();
    expect((await checkNostrRelay('wss://refuse.test', nostr.ws, 3000)).error).toMatch(/refused: blocked/);
    expect((await checkNostrRelay('wss://missing.test', nostr.ws, 3000)).error).toMatch(/connection failed/);
  });

  it('excludes a late subscription timer from Nostr echo latency', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let delay = 0;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => Date.now() + delay);
    try {
      const nostr = new FakeNostrNetwork();
      nostr.add('wss://ok.test', { latency: 1 });
      const result = checkNostrRelay('wss://ok.test', nostr.ws);
      vi.advanceTimersByTime(10);
      delay = 1200; // the browser suspended timers between subscription and publish
      vi.advanceTimersByTime(400);
      expect(await result).toMatchObject({ ok: true, connectMs: 1, echoMs: 2 });
    } finally {
      now.mockRestore();
      vi.useRealTimers();
    }
  });

  it('checks MQTT brokers with an echo', async () => {
    const mq = new FakeMqttNetwork();
    mq.add('wss://b.test/mqtt', { latency: 1 });
    mq.add('wss://no.test/mqtt', { latency: 1, refuseCode: 5 });
    expect(await checkMqttBroker('wss://b.test/mqtt', mq.ws, 3000)).toMatchObject({ ok: true });
    expect((await checkMqttBroker('wss://no.test/mqtt', mq.ws, 3000)).ok).toBe(false);
  });

  it('does not count an MQTT echo without an acknowledged subscription', async () => {
    vi.useFakeTimers();
    try {
      const mq = new FakeMqttNetwork();
      const broker = mq.add('wss://b.test/mqtt', { ignoreSuback: true });
      const result = checkMqttBroker(broker.url, mq.ws, 1000);
      vi.advanceTimersByTime(1100);
      expect(await result).toMatchObject({ ok: false, echoMs: null });
      expect(broker.stats.publishes).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not publish after a Nostr probe timed out', async () => {
    vi.useFakeTimers();
    try {
      const nostr = new FakeNostrNetwork();
      const relay = nostr.add('wss://slow.test');
      const probe = checkNostrRelay(relay.url, nostr.ws, 100);
      vi.advanceTimersByTime(10);
      const [conn] = relay.connections;
      const send = vi.spyOn(conn.socket, 'send');
      vi.advanceTimersByTime(400);
      expect(await probe).toMatchObject({ ok: false, error: 'no echo' });
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects altered echoes on both transports', async () => {
    vi.useFakeTimers();
    try {
      const nostr = new FakeNostrNetwork();
      const relay = nostr.add('wss://relay.test');
      const mq = new FakeMqttNetwork();
      const broker = mq.add('wss://broker.test');
      const report = checkNetwork({
        nostr: [relay.url], mqtt: [broker.url], rtc: null, timeoutMs: 500,
        ws: (url, protocol) => protocol ? mq.ws(url, protocol) : nostr.ws(url),
      });
      vi.advanceTimersByTime(3);
      const [n] = relay.connections;
      const [m] = broker.connections;
      const pushNostr = n.push.bind(n);
      n.push = (message) => {
        if (message[0] === 'EVENT') (message[2] as { content: string }).content = 'changed';
        pushNostr(message);
      };
      const pushMqtt = m.push.bind(m);
      m.push = (packet) => {
        if (packet[0] >> 4 === 3) packet[packet.length - 1] ^= 1;
        pushMqtt(packet);
      };
      vi.advanceTimersByTime(600);
      expect((await report).summary.relays).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the ICE probe immediately on synchronous setup failure', async () => {
    const close = vi.fn();
    class FailedRTC {
      close = close;
      createDataChannel() { throw new Error('disabled'); }
    }
    await expect(gatherCandidates([], FailedRTC as unknown as typeof RTCPeerConnection)).resolves.toEqual([]);
    expect(close).toHaveBeenCalledOnce();
  });

  it('summarises a whole check', async () => {
    const nostr = new FakeNostrNetwork();
    nostr.add('wss://ok.test', { latency: 1 });
    const mq = new FakeMqttNetwork();
    mq.add('wss://b.test/mqtt', { latency: 1 });
    const ws: WsFactory = (url, p) => (url.includes('mqtt') ? mq.ws(url, p) : nostr.ws(url, p));
    const r = await checkNetwork({ nostr: ['wss://ok.test'], mqtt: ['wss://b.test/mqtt'], ws, rtc: null, timeoutMs: 3000 });
    expect([...r.nostr, ...r.mqtt].map((e) => [e.url, e.ok, e.error])).toEqual([
      ['wss://ok.test', true, null],
      ['wss://b.test/mqtt', true, null],
    ]);
    expect(r.summary).toEqual({ relays: 2, direct: 'unlikely', ok: true });
    expect(r.webrtc.available).toBe(false);
  });

  it('classifies NAT types from ICE candidates', () => {
    const host = 'candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host generation 0';
    const s1 = 'candidate:2 1 udp 1686052607 203.0.113.7 50000 typ srflx raddr 192.168.1.2 rport 50000';
    const s2same = 'candidate:3 1 udp 1686052607 203.0.113.7 50000 typ srflx raddr 192.168.1.2 rport 50000';
    const s2diff = 'candidate:3 1 udp 1686052607 203.0.113.7 61000 typ srflx raddr 192.168.1.2 rport 50000';
    expect(classifyNat([])).toBe('blocked');
    expect(classifyNat([host])).toBe('unknown');
    expect(classifyNat([host, s1, s2same])).toBe('cone');
    expect(classifyNat([host, s1, s2diff])).toBe('symmetric');
    expect(classifyNat([host, s1, s2diff.replace('192.168.1.2', '192.168.1.3')])).toBe('unknown');
    expect(classifyNat([host, s1, s2same.replace('rport 50000', 'rport 50001')])).toBe('unknown');
    expect(classifyNat(['candidate:1 1 udp 2122260223 203.0.113.7 50000 typ host', s1])).toBe('open');
  });

  it.each(['rport 50000', 'raddr 192.168.1.2', 'raddr 0.0.0.0 rport 50000', 'raddr :: rport 50000', 'raddr 192.168.1.2 rport 0'])(
    'does not infer NAT behavior from incomplete or redacted socket details: %s',
    (related) => {
      const candidate = (port: number) => `candidate:2 1 udp 1686052607 203.0.113.7 ${port} typ srflx ${related}`;
      expect(classifyNat([candidate(50000), candidate(61000)])).toBe('unknown');
    },
  );
});

describe('one-call sessions', () => {
  it('createTurnMatch opens seat, room and match; a second tab is refused', async () => {
    const net = new MemoryNetwork(realClock).medium('relay', { latency: 5 });
    await roomSecrets('ttt', 'ABCDEFGHJK');
    const storage = new MemoryStorage();
    const locks = new MemoryLocks();
    const common = { app: { id: 'ttt', protocol: 1 }, code: 'ABCDEFGHJK', engine: ticTacToe(), mailbox: false as const, leaveOnPageHide: false };
    const host = await createTurnMatch({ ...common, role: 'host', storage, locks, paths: [net.path('relay')] });
    await expect(createTurnMatch({ ...common, role: 'host', storage, locks, paths: [net.path('relay')] })).rejects.toBeInstanceOf(HostlessError);
    const guest = await createTurnMatch({ ...common, role: 'guest', storage: new MemoryStorage(), locks: new MemoryLocks(), paths: [net.path('relay')] });
    host.ready({ name: 'H' });
    guest.ready({ name: 'G' });
    for (let i = 0; i < 100 && (host.phase !== 'playing' || guest.phase !== 'playing'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(host.phase).toBe('playing');
    const mover = host.myTurn ? host : guest;
    expect(mover.move(firstFree(mover.state!))).toBe(true);
    for (let i = 0; i < 100 && (guest.history.length < 1 || host.history.length < 1); i++) await new Promise((r) => setTimeout(r, 20));
    expect(guest.history).toHaveLength(1);
    expect(host.seat?.persistent).toBe(true);
    await host.close();
    await guest.close();
    // the seat is free again and remembers the match
    const again = await createTurnMatch({ ...common, role: 'host', storage, locks, paths: [net.path('relay')] });
    expect(again.history).toHaveLength(1);
    await again.close();
  });

  it('createReplica works without persistence', async () => {
    const net = new MemoryNetwork(realClock).medium('relay', { latency: 5 });
    const common = { app: { id: 'paint', protocol: 1 }, code: 'ABCDEFGHJK', persist: false, leaveOnPageHide: false, paths: [net.path('relay')] };
    const a = await createReplica<{ c: number }>(common);
    const b = await createReplica<{ c: number }>(common);
    expect(a.seat).toBeNull();
    a.push({ c: 1 });
    for (let i = 0; i < 200 && b.size < 1; i++) await new Promise((r) => setTimeout(r, 20));
    expect(b.size).toBe(1);
    await Promise.all([a.close(), b.close()]);
  });
});
