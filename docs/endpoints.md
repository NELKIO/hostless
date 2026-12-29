# Public endpoints

`paths` selects **live room traffic only**. Even with `paths: ['direct']`, `createTurnMatch` can
contact public Nostr storage to publish or retrieve final histories. Neither `nostr.relays` nor
`direct.relays` changes the mailbox. Set `mailbox: false` to disable it, or supply `mailboxRelays`.

For example, use only your own Nostr servers for live traffic and final histories:

```ts
const match = await createTurnMatch({
  app, code, role, engine,
  paths: ['nostr'],
  nostr: { relays: ['wss://live.example.org'] },
  mailboxRelays: ['wss://storage.example.org'],
});
```

For offline play between same-origin tabs, use `paths: ['broadcast'], mailbox: false` instead.
Check each feature you enable; their defaults are independent (`src/paths/defaults.ts`):

| feature | settings |
|---|---|
| WebRTC (`direct`) | `direct.relays` for Nostr signaling, `direct.stun` for ICE discovery (both public by default), optional `direct.turn`; `direct.rtcConfig.iceServers` overrides the STUN list |
| live relay paths | `nostr.relays`, `mqtt.brokers`; omit unused paths from `paths` |
| TurnMatch mailbox | `mailboxRelays` for storage; shares `nostr.ws` if supplied |
| DeviceSync and PublicStats | set `relays` separately on each, or omit these services |
| `checkNetwork()` | independent probes: set `nostr`, `mqtt` and `stun` lists, or skip diagnostics |

## Checking endpoints

From the source checkout, re-check from your network:

```sh
npm run scan    # builds and writes docs/endpoints.json
```

The scan checks, for each Nostr relay, that an anonymous ephemeral event (kind 25050) published on one
socket arrives on another, and that a 60 KB replaceable event (kind 30078) with a NIP-40 expiration is
accepted and returned intact; for each MQTT broker, a publish/subscribe echo.

Result of 2026-11-24 (`docs/endpoints.json` in the source checkout):

| relay | live (25050) | storage (30078, 60 KB) |
|---|---|---|
| relay.primal.net, nos.lol, nostr.mom, relay.nostr.net, nostr-01.yakihonne.com, relay.ditto.pub, bucket.coracle.social, relay.snort.social, relay.wavlake.com, fanfares.nostr1.com, relay.mleku.dev, nostr.21crypto.ch | yes | yes |
| relay.damus.io | unreachable from the scanning network that day (worked earlier and in the source games) | — |
| offchain.pub | yes | refused (web of trust) |
| nostr.wine, purplepag.es, nostr.oxtr.dev | refused (paid / kind not allowed / disk full) | — |
| relay.agora.social, relay.nostr.band, relay.0xchat.com | unreachable | — |

| MQTT broker | echo |
|---|---|
| broker.emqx.io:8084, broker.hivemq.com:8884, test.mosquitto.org:8081 | 75–93 ms |
| public.mqtthq.com, mqtt.eclipseprojects.io | unreachable |

Notes from the field (influence-web, October 2026): from Russian home networks without a VPN, the
large Cloudflare/Hetzner-hosted relays freeze sockets after ~16–30 KB while wavlake, fanfares,
mleku and 21crypto carried long sessions — hence their place at the top of the live list. Connection
hopping (see [architecture](architecture.md)) keeps the others usable anyway.

For production, consider a relay you control (e.g. strfry or nostr-rs-relay) and a broker
(Mosquitto with WebSockets). List public services only if you intend to use them: live paths
rotate traffic across endpoints, and storage writes can go to every listed relay.
