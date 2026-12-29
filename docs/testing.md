# Testing your game

`hostless/testing` lets you simulate network conditions and advance room timers in one process:

```ts
import { joinRoomWith, TurnMatch } from 'hostless';
import { ManualClock, MemoryNetwork } from 'hostless/testing';

const clock = new ManualClock();
const net = new MemoryNetwork(clock, /* seed */ 7)
  .medium('direct', { direct: true, latency: 15 })
  .medium('relay', { latency: 150, jitter: 200, loss: 0.2, duplicate: 0.1 });

const app = { id: 'my-game', protocol: 1 };
const join = () => joinRoomWith({
  app, code: 'ABCDEFGHJK', clock, leaveOnPageHide: false,
  paths: [net.path('direct'), net.path('relay')],
});
const [a, b] = [await join(), await join()];
const host = new TurnMatch({ room: a, engine, role: 'host', clock });
const guest = new TurnMatch({ room: b, engine, role: 'guest', clock });
await clock.advanceAsync(3000, 50);   // time moves only when you say so

net.freeze('direct', b.peerId);       // the direct channel dies silently
net.partition('relay', a.peerId, b.peerId);
net.setUp('relay', false);            // the whole medium goes down

const receipt = a.channel<string>('chat').sendConfirmed(b.peerId, 'hello', { timeoutMs: 200 });
await clock.advanceAsync(200);
console.log(await receipt, a.linkStats(b.peerId)?.queued); // timeout; still queued

host.destroy();
guest.destroy();
const leaving = Promise.all([a.leave(), b.leave()]);
await clock.advanceAsync(200); // leave() waits 150 ms before closing paths
await leaving;
```

Start a timed operation **before** advancing the clock, then await its result. A timeout does
not withdraw a message: restore connectivity to test late delivery (see `tests/unit/delivery.test.ts`).
The seed controls network conditions, not generated identities or game randomness.

With `createTurnMatch`, pass `mailbox: false` for isolated tests: `paths: [net.path('relay')]`
alone still permits public Nostr storage. To exercise the mailbox, set `mailboxRelays` to fake
URLs and `nostr: { ws: fake.ws }`. One-shot relay request deadlines use real timers.

Also available: `FakeNostrNetwork` (NIP-01/NIP-40 relays that can refuse, rate-limit, close
subscriptions, be down or freeze sockets after N bytes), `FakeMqttNetwork`, `FakeTrystero`,
`MemoryStorage` (can fail writes / hit a quota) and `MemoryLocks`. Inject fake Nostr and MQTT
WebSocket factories into their paths, e.g. `nostrPath({ relays, ws: fake.ws })`. For reload tests,
reuse `storage` and `locks` and await the factory session's `close()` while advancing the clock.

## This repository's own tests

Run from a source checkout. Browser scenarios need Chromium (`CHROME_PATH` or the Playwright cache).

| command | what |
|---|---|
| `npm test` | unit + integration (Node): crypto vectors, codecs, link fuzzing under loss, delivery receipts, session recovery, storage failures, sync scenarios, CRDT laws, fake relays and brokers |
| `npm run test:browser` | builds, then Chromium scenarios with real WebRTC and local relay/broker servers: path failures, reload, mailbox results, co-op canvas, device sync, invite and storage regressions |
| `npm run test:package` | build and install the actual npm tarball in a fresh directory, check exports, imports and the local demo server (needs registry access or cached dependencies) |
| `npm run test:live` | the same scenarios through public relays, brokers and signaling |
| `FUZZ_RUNS=400 npm test -- --testTimeout=180000` | longer fuzzing |
