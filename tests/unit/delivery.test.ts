import { describe, expect, it } from 'vitest';
import { collect, crash, world } from '../helpers.js';
import type { DeliveryResult } from '../../src/index.js';
import { Identity } from '../../src/identity.js';

async function pair() {
  const w = world({ media: { direct: { direct: true, latency: 15 } } });
  const opts = { link: { segmentBytes: 64, maxQueued: 12, windowDirect: 2, compressAbove: 5000 } };
  const a = await w.join(opts);
  const b = await w.join(opts);
  await w.run(500);
  return { ...w, a, b, peer: b.peerId };
}

describe('transport receipts', () => {
  it('confirms the final segment of this message, not later traffic on the link', async () => {
    const { run, a, b, peer } = await pair();
    const messages = collect(b, 'chat');
    const results: DeliveryResult[] = [];
    const chat = a.channel<string>('chat');
    const text = 'x'.repeat(140);
    void chat.sendConfirmed(peer, text).then((r) => results.push(r));
    void chat.sendConfirmed(peer, 'y'.repeat(360)).then((r) => results.push(r));
    const snapshot = a.linkStats(peer)!;
    expect(snapshot.queued).toBe(9);
    await run(60);
    expect(results).toEqual([]);
    await run(50);
    expect(results).toEqual(['acked']);
    expect(messages).toEqual([text]);
    expect(a.delivered(peer)).toBe(false);
    await run(500);
    expect(results).toEqual(['acked', 'acked']);
    expect(a.linkStats(peer)).toMatchObject({ queued: 0, sentMessages: 2 });
    expect(snapshot.queued).toBe(9);
    expect(b.linkStats(a.peerId)?.receivedMessages).toBe(2);
  });

  it('confirms over a different path when the data path refuses the return ACK', async () => {
    const w = world({ media: { direct: { direct: true }, relay: {} } });
    const sender = Identity.generate();
    const receiver = Identity.generate();
    const relay = w.net.attach('relay', sender.peerId);
    const direct = w.net.attach('direct', receiver.peerId);
    const a = await w.join({ identity: sender, paths: [w.net.path('direct'), relay] });
    const b = await w.join({ identity: receiver, paths: [direct, w.net.path('relay')] });
    await w.run(500);
    relay.send = direct.send = () => false;
    const got = collect(b);
    const receipt = a.sendConfirmed(b.peerId, 'one way each', { timeoutMs: 1500 });
    await w.run(1500);
    expect(got).toEqual(['one way each']);
    expect(await receipt).toBe('acked');
    expect(a.linkStats(b.peerId)?.retransmits).toBe(0);
  });

  it('reports timeout or cancellation without silently withdrawing queued messages', async () => {
    const { a, b, peer, net, run } = await pair();
    const messages = collect(b);
    net.partition('direct', a.peerId, peer);
    const controller = new AbortController();
    const pending = a.sendConfirmed(peer, 1, { signal: controller.signal });
    controller.abort();
    expect(await pending).toBe('aborted');
    expect(await a.sendConfirmed(peer, 2, { signal: controller.signal })).toBe('aborted');
    const timeout = a.sendConfirmed(peer, 3, { timeoutMs: 200 });
    await run(200);
    expect(await timeout).toBe('timeout');
    expect(a.linkStats(peer)?.queued).toBe(2);
    net.partition('direct', a.peerId, peer, false);
    await run(3000);
    expect(messages).toEqual([1, 3]);
    expect(a.linkStats(peer)?.retransmits).toBeGreaterThan(0);
  });

  it('reports queue refusal, missing peer, invalid timeout and closed room without timers', async () => {
    const { a, peer, clock, run } = await pair();
    const before = clock.pending;
    expect(await a.sendConfirmed(peer, 'x'.repeat(1000))).toBe('refused');
    expect(await a.sendConfirmed('missing', 1)).toBe('disconnected');
    expect(a.linkStats('missing')).toBeNull();
    await expect(a.sendConfirmed(peer, 1, { timeoutMs: NaN })).rejects.toThrow(RangeError);
    expect(clock.pending).toBe(before);
    const receipt = a.sendConfirmed(peer, 1);
    const closed = a.leave();
    expect(await receipt).toBe('closed');
    expect(await a.sendConfirmed(peer, 1)).toBe('closed');
    await run(500);
    await closed;
  });

  it('does not confirm a message with an ACK from a replacement session', async () => {
    const { a, b, peer, join, run } = await pair();
    crash(b);
    const receipt = a.sendConfirmed(peer, 'old');
    const replacement = await join({ identity: b.identity });
    await run(1000);
    expect(await receipt).toBe('disconnected');
    const fresh = a.sendConfirmed(peer, 'new');
    await run(500);
    expect(await fresh).toBe('acked');
    const last = a.sendConfirmed(peer, 'last');
    const closed = replacement.leave();
    await run(500);
    expect(await last).toBe('disconnected');
    await closed;
  });
});
