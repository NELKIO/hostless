# Security model

## What third parties see

Room payloads are encrypted, **not anonymous**. Services can see connection addresses, timing,
sizes and routing information such as room and peer topics derived from the app id and room code.
Nostr relays and MQTT brokers carrying DATA frames also see **both sender and recipient peer IDs**
in the plaintext, authenticated header. They can correlate who talks to whom across reloads of
the same persistent seat, even though live Nostr events use a throwaway signing key.

Storage relays see the signing public key: the same seat ID for a mailbox archive, an account key
for DeviceSync or a browser key for PublicStats. Mailbox histories and sync documents are encrypted.
**PublicStats reports are public**: never put player secrets or private information in them.

## Who can do what

| actor | can | cannot |
|---|---|---|
| a relay or broker without keys | observe metadata, drop, delay, reorder or duplicate frames; refuse to store | read encrypted payloads or forge authenticated changes |
| an eavesdropper on the relays | count rooms and traffic | brute-force a 10-symbol code offline cheaply: each guess costs a 60 000-round PBKDF2, 2^50 guesses |
| someone with the room code | join while there is room (`maxPeers`), read hellos (name, meta) and decrypt room-key mailbox archives | read live pairwise data between two other peers, forge their moves or ops (signatures), impersonate their identity, reset their links by replaying old hellos (monotonic `at`) |
| a player in a TurnMatch | resign, stall, leave | make an honest peer accept an invalid move or replace a verified history prefix |
| a player in a Replica | spam valid ops | forge ops of others; one invalid op of theirs blocks only their own later ops |
| a guest in HostAuthority | send requests | change state the host did not accept (guests verify by hash) |
| the host in HostAuthority | anything (it is the authority) | — choose TurnMatch if that matters |
| anyone | publish fake PublicStats reports | — treat totals as indicative |

## Identities

A participant key is a secp256k1 secret. Seats (`openSeat`) keep one per (app, room, role) in
localStorage, guarded by an exclusive Web Lock. Without lock support the seat uses an in-memory
identity instead. A persistent seat's `commit()` refuses a move or op if it cannot save the journal;
a volatile seat can commit in memory only. See [seat lifecycle](sessions.md#seats-and-reloads).

## Limits

- Room codes are invitations; share them like a link to a private document. A mailbox recipient
  list is checked by the reader, not a separate encryption key. `inviteLink` puts the new code in the
  URL fragment and removes old `room`, `host` and `sync` query parameters. Other query parameters
  remain: use a clean `base` if they may contain private data.
- Pin the host from a trusted invite. In TurnMatch the pin restricts accepted match headers, **not
  room access**. Lobby lineups go to every connected participant, even those who never get a seat.
  Keep secrets out of lineups and room metadata.
- TurnMatch detects inconsistent initial states, not every rules difference. It does not prevent
  a modified client from signing conflicting moves or a host from choosing the setup seed.
- HostAuthority state and actions are public to seated guests. Store any host secrets separately.
- A long, public room (a link posted on a forum) is joinable by anyone until `maxPeers`.
- The sync key is the account. Losing it loses access; leaking it gives full access to that document.
- Public relays are third-party services; availability is not guaranteed.
