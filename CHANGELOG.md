# Changelog

## 0.3.0 — 2026-12-29

- Add `sendConfirmed()` to links, rooms and channels, plus `Room.linkStats()`. A receipt tracks
  a specific message's transport ACK, not application processing. Timeouts don't cancel delivery.
- Add `savedRole()` for TurnMatch and HostAuthority recovery, `Seat.tryRemove()` for checked
  deletion, and additional session options on the one-call factories. Host recovery with a pin
  now requires the original identity (`host-mismatch`). Factories reject journals tagged with
  another protocol (`protocol-mismatch`); pre-0.3 records are assumed compatible until rewritten.
- Fix delivery and discovery under path refusal, delayed frames, connection churn and relay
  failures. Correct MQTT and WebRTC lifecycle handling and cap Nostr query responses per relay.
- Fix journal and lock handling, TurnMatch recovery and event order, HostAuthority retries, and
  Replica replay and operation ownership. Recover independently verified mailbox finals even
  when the relay disconnects before completing its query.
- Protect sync accounts against failed reads and stale controls, use the transaction's current
  save for atomic merges, and preserve the original timestamp when retrying partial stats writes.
  PublicStats query budgets can be configured with `maxResponseBytes` and `maxEvents`.
- Keep host pins in invites, strip old sync keys from shared URLs and improve demo error handling.
  Update English and Russian usage examples and document privacy and recovery limits. Include
  TypeScript declarations for `hostless/browser` and check an installed tarball in CI.

## 0.2.0 — 2026-12-27

- Resume same-session delivery after asymmetric timeouts. Fix ACK handling, path fallback,
  relay selection, MQTT subscriptions and WebRTC diagnostics. No wire protocol changes.
- Preserve committed seats on failed reads and writes. Fix long Replica journal replay,
  TurnMatch lineup agreement, result settlement and mailbox recovery, and HostAuthority
  commit ordering, request retries and release handling.
- Add `Room.fits()`, optional atomic DeviceSync updates and `PublicStats.reachable`.
  `DeviceSync.unlink()` now reports whether the key was removed. Oversized unreliable
  sends return `false`; already settled results no longer emit `result` on reload.
- Keep invite host hints and bundled UI registration, surface storage and connection failures,
  and coordinate clicker progress between tabs with IndexedDB transactions and BroadcastChannel.

## 0.1.0 — 2026-11-24

First release: the multiplayer layers of influence-web, RU-Fast-Food-Locator-Game and hexceed-web,
merged into one library.

- Rooms over direct WebRTC (Trystero), Nostr relays, MQTT brokers and BroadcastChannel at once, with
  one reliable link per peer (seq/ack/SACK/RTO, congestion window, fragmentation, compression).
- Signed hellos, pairwise-encrypted data frames, slow-KDF room topics.
- Nostr connection hopping against DPI freezes; standby relays; refusal and rate-limit handling.
- Sessions: TurnMatch (signed moves, write-ahead journal, restore, version stop, mailbox),
  Replica (signed op log, anti-entropy, total order, cached fold), HostAuthority.
- Seats with Web Locks; DeviceSync with CRDT toolkit; PublicStats; checkNetwork.
- Optional custom elements; test doubles (memory network, fake relays/brokers/Trystero, manual clock).
- Fixes relative to the source games: seq reuse after reload (hexceed), unsigned identities and op
  authors (hexceed), unchecked protocol versions (hexceed), relay size limit for large messages
  (hexceed), non-idempotent merge (hexceed), 4-symbol codes (influence), replayed-hello link resets
  (influence), silent queue eviction (influence), missing tab lock (influence), retransmission bursts
  that re-froze relay sockets (new), throwing `new WebSocket` (locator).
- Hardened after an independent review: replay-proof liveness (replayed relay frames no longer keep a
  vanished peer alive), no ghost peers after a goodbye, no key agreement or cache growth for unknown
  senders, segment size limits, no lobby livelock when a lineup changes while the host starts (the
  host replaces the match), no version-reply loops, optional host pinning via invite links, host
  answers persisted with the state (no double-applied requests after a host reload), bounded Lamport
  clocks and pending buffers in Replica, bounded Replica journals, seats that recover from a failed
  write, a timeout for Nostr replacement sockets, correct publishing from devices whose clock is behind.
