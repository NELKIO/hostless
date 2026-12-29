# Architecture

```
 ui/          <hostless-lobby> <hostless-link> <hostless-sync> <hostless-netcheck>   (optional)
 sessions/    TurnMatch          Replica (op log)          HostAuthority
 room/        Room: identity, signed hello, peers, liveness, versions, channels
 room/link    Link: seq / ack / SACK / RTO / congestion window / fragmentation / deflate
 paths/       direct (Trystero WebRTC) · nostr · mqtt · broadcast (tabs) · memory (tests)
 crypto/      sha256 · HKDF · PBKDF2 · AES-GCM · BIP-340 Schnorr · x-only ECDH · deflate
 storage/     seats (identity + journal, Web Locks) · safe key-value store
 mailbox · sync (DeviceSync + crdt) · stats (PublicStats) · diag (checkNetwork, netlog)
```

Inject paths, a clock, WebSocket factories, storage and locks to [test in Node](testing.md).
For the optional custom elements, `import 'hostless/ui/register'`; `hostless/ui` alone registers nothing.

## From a room code to a delivered move

1. **Secrets.** `PBKDF2-SHA256(code, "hostless/1/room/" + appId, 60 000)` → master; HKDF gives the
   public `topic`, the `roomKey` (hellos, mailbox), the Trystero password and the pair salt.
   Routing topics are public; so are DATA frame addresses (see [security](security.md)).
2. **Paths start.** Each path is a datagram bus into the room:
   - `direct`: Trystero joins signaling room `topic` on public Nostr relays and opens WebRTC data
     channels to the other browsers;
   - `nostr`: initially up to 8 relays (more on standby), subscribed to the room and our own peer
     topics. Signed ephemeral events (kind 25050) rotate over up to 2 live relays per destination
     by default (`fanout`), up to twice that for room announcements;
   - `mqtt`: three public brokers by default; up to 2 per frame, rotating per destination;
   - `broadcast`: a BroadcastChannel for tabs of one browser.
3. **Hello.** Every path carries a HELLO with the sender, session ID, timestamp, `app`, `meta`
   and path hints, encrypted with the room key and Schnorr-signed by the participant identity.
   For a compatible peer, a verified hello can create a **Link** or reset it on a newer session.
   A different `app.protocol` triggers `room.on('incompatible', ...)` instead; the app handles the UI.
4. **Data.** Reliable messages are JSON, optionally deflated above 1 KiB, then split into numbered
   segments. `link.segmentBytes` must be a positive safe integer; the room caps it to fit its
   smallest outbound path frame (Nostr default: 2 400 B) and a 16 KiB frame ceiling. Each DATA frame seals its
   segment with the pairwise key (ECDH of the two identities). Both peer IDs are authenticated
   but unencrypted, so a relay can recognize a returning seat.
5. **Path choice.** One healthy direct path first; otherwise use the reachable relay *paths* in
   parallel, each with its own fanout. Timeouts trigger retries across open paths with backoff;
   a path that comes up carries segments already in flight.
6. **Sessions** ride on named channels of the room: `tm` (TurnMatch), `rp` (Replica), `ha`
   (HostAuthority), or your own.

## Reliability in numbers

| | direct | relays |
|---|---|---|
| ack delay | 20 ms | 200 ms (acks batch) |
| RTO floor / cap | 250 ms / 4 s | 700 ms / 4 s |
| ping | every 2 s | 4 s while carrying traffic, 30 s idle |
| window | up to 256 segments | up to 24 segments |
| congestion | on timeout: window → 2, ssthresh = half; slow start, then +1 per RTT | same |
| holes | reported (SACK, up to 32) once older than 150 ms | same |

Peers are `away` after 12 s of silence and leave the active room after 60 s (or a goodbye).
After a timeout the room retains up to `maxPeers` inactive links. A newer hello for the same
session resumes sequence numbers and pending deliveries; a restart creates a new sequence space.
A goodbye or eviction discards the link. That peer must then open a fresh session; reusing the
old session ID could acknowledge new messages as duplicates. A fixed 32 KiB Bloom filter remembers
discarded session IDs for the room's lifetime. After heavy churn it can reject a fresh session by
mistake; reopen the room if that happens. Reliable delivery is ordered and deduplicated **within
that link**, not exactly once across restarts. Sessions have their own recovery protocols.

## Sending and confirming messages

`joinRoom()` does not wait for a peer. Subscribe before sending. `send()` returns whether the local
link accepted the message; `broadcast()` counts accepting links, not recipients that processed it.

```ts
const chat = room.channel<string>('chat');
chat.on(({ peer, data }) => display(peer, data));
await room.waitForPeer(); // or enable the send button on peer-join
if (chat.broadcast('hello') === 0) showNotSent();
```

`room.fits(data, channel)` checks the uncompressed JSON size including the channel (1 MiB by
default), not queue space or reachability. With `{ reliable: false }` the message must also fit
one segment; `send` returns `false` rather than switching to reliable delivery.

For **one reliable message**, `room.sendConfirmed(peerId, data, { channel, timeoutMs, signal })`
and `channel.sendConfirmed(peerId, data, { timeoutMs, signal })` return `Promise<DeliveryResult>`.
Pass just `peerId` and `data` for defaults. The room uses `'app'`; `chat` supplies its own name.

| result | meaning |
|---|---|
| `acked` | The peer's cumulative transport ACK covers this message's last segment. Later messages may still be pending. |
| `refused` | Not queued: encoding failed, message too large, or insufficient queue space. |
| `timeout` | No confirmation within `timeoutMs` (default 15,000 ms). |
| `aborted` | The `AbortSignal` cancelled the wait. An already-aborted signal prevents enqueueing. |
| `disconnected` | No active peer at send time, or the link was discarded or reset before confirmation. |
| `closed` | The local room closed before sending or while waiting. |

Use a finite `timeoutMs` from 0 to 2,147,483,647; the link rejects invalid values with `RangeError`.
Timing out or aborting **does not withdraw queued data**. An ACK proves neither application
processing nor durable storage. If you retry, use a stable message ID and deduplicate at the
receiver; add an application reply when the effect matters.

`room.linkStats(peerId)` returns `null` without an active link, otherwise a snapshot of
`sentMessages`, `sentSegments`, `retransmits`, `receivedMessages`, `duplicates` and `queued`.
`queued` counts unsent and in-flight reliable **segments** across all channels, not messages.
`sentMessages` counts reliable enqueues, not ACKs; `sentSegments` includes retries and copies
sent over different paths. `receivedMessages` also includes decoded unreliable messages.
`room.delivered(peerId)` checks whether that whole active queue is empty, not a particular receipt.

## Connection hopping (Nostr, against DPI)

Some networks let a TLS connection to foreign hosting carry only ~10–16 KB and then freeze it
silently. The Nostr path watches for overdue relay OKs and silence (`okTimeoutMs`: 1.5 s by
default). A replacement socket carries the newest pending events that fit half the learned byte
budget, if known. Later sockets can be replaced early at 70% of that budget. Relays that refuse,
repeatedly rate-limit, close the subscription or never answer can be dropped in favor of a standby.
A standby takes over an active slot rather than adding one beyond `maxRelays`. Nostr receives
frames up to the room's 16 KiB ceiling even if its own outgoing `maxFrame` is lower.
A relay OK is not a peer ACK.

## Where each idea came from

| idea | origin |
|---|---|
| all paths at once, seq/ack/SACK/RTO, direct suspicion, kick on path recovery | influence-web `multipath.ts` |
| connection hopping, budgets, refusal handling, fanout rotation, relay masks | influence-web `nostrRelay.ts` |
| MQTT relay | influence-web `mqttRelay.ts` (re-done as a ~250-line client) |
| signed per-seat identity, Web-Lock journal, write-ahead commit | RU-Fast-Food-Locator `duel-journal.js`, `duel-room.js` |
| turn match: revisioned lobby, signature of the setup, history replay, version stop, liveness | RU-Fast-Food-Locator `duel-room.js` |
| final journal on relays with NIP-40 | RU-Fast-Food-Locator `duel-mailbox.js` |
| device sync, CRDT ledger, clock-ahead handling, unreadable/outdated guards | RU-Fast-Food-Locator `sync.js`, `sync-merge.js` |
| public statistics | RU-Fast-Food-Locator `site-stats.js` |
| op log with version vectors, injected dependencies, shared crypto module | hexceed-web `coop.ts`, `room.ts`, `nostr.ts` |
| host-authoritative room with hash check and snapshots | influence-web `battleRoom.ts` |
| congestion window, pairwise keys, signed ops, fragmentation, standby relays | new in hostless |
