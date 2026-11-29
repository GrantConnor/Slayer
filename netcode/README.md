# netcode

WebRTC netcode for host-authoritative games with 2–8 players (star topology: every guest connects only to the host). Browser ES modules, plain JS with JSDoc types, no build step. In Electron it runs in the **renderer**.

It must stay game-agnostic. Nothing in this folder may mention a specific game. Game rules and message schemas belong in the game's own glue file.

## Use

```js
import { hostRoom, joinRoom } from './netcode/index.js';

// Runs on every incoming game message before your code sees it. Return { ok: true, data } to deliver `data`.
const validate = (channel, msg) => (isValid(channel, msg) ? { ok: true, data: msg } : { ok: false, error: { code: 'invalid', message: '' } });

const h = await hostRoom({ signalingUrl, gameId: 'my-game', version: '1.2.3', maxPlayers: 4, validate });
if (!h.ok) return showError(h.error);          // every call returns { ok, data } | { ok: false, error: { code, message } }
const session = h.data;                         // session.code is the room code to share

const g = await joinRoom({ signalingUrl, gameId: 'my-game', version: '1.2.3', code, validate });

session.send(peerId, 'reliable', msg);         // host → a guest, or guest → host (session.hostId)
session.broadcast('fast', snapshot);           // host only
session.on('message', ({ from, channel, msg }) => {});
session.on('peer-joined', ({ peerId }) => {});
session.on('peer-left', ({ peerId, reason }) => {});
session.on('status', ({ state, rttMs, peerId }) => {});
session.on('closed', ({ reason }) => {});
await session.route(peerId);                   // 'direct' | 'relay'
session.close();
```

Options shared by both: `ratePerSecond` (incoming messages per peer, default 60, heartbeats included) and `forceRelay` (send everything through TURN, which hides players' IP addresses from each other).

## Channels

- **`reliable`**: ordered, guaranteed delivery. Use it for events that must arrive, such as joins and chat. A send fails with `backpressure` once 1 MB is queued.
- **`fast`**: unordered, no retransmits. Use it for positions and snapshots. While 16 KB is queued, sends return `{ dropped: true }` instead of queueing behind a congested link.

Messages are JSON and capped at 16 KB once encoded.

## Behaviour

- **Heartbeat:** a ping every second on `fast`. `status` events carry `rttMs`. If a peer is silent for 5 s, it is dropped with reason `timeout`.
- **Trust boundary:** an incoming message is delivered only if it decodes, fits the rate limit and passes `validate`. After 20 failures, the peer is dropped with reason `misbehaving`.
- **Host signaling drop:** the host reconnects using its resume token for up to 15 s. Peer connections keep running in the meantime. A guest that joins during that window is connected once the host is back.
- **Guests can't resume.** If a guest's signaling socket closes, its session ends with `signaling-lost`, and the host drops that guest.
- **Close reasons:** `closed` (you called close), `host-closed`, `host-left` (the host's grace ran out), `signaling-lost`, `timeout`, `disconnected`, `misbehaving`, `negotiation-failed` and `connect-timeout`.

## Test

`test/loopback.html` runs a host and guests in one page. Each player runs in its own iframe. Serve the repo root over HTTP, start `wrangler dev` in `signaling/`, then open:

```
http://127.0.0.1:8080/netcode/test/loopback.html
http://127.0.0.1:8080/netcode/test/loopback.html?signal=https://<worker>.workers.dev&relay=1   # adds the forced-TURN test
```

Results appear on the page and in `window.__results`. `window.__done` is set when the run finishes.
