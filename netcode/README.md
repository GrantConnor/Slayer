# netcode

Party multiplayer for Slayer Hub. Each party is a room on a Cloudflare Worker, and **the room is the server**: every player opens one WebSocket to it, and it routes every message. No player hosts, and nobody connects directly to anyone else.

| Part | File | Runs in |
| --- | --- | --- |
| Transport | `netcode/party-client.js`, `netcode/result.js` | game renderer (browser ES modules, plain JS with JSDoc types, no build step) |
| Game glue | `multiplayer-client.js`, `trading.js` | game renderer |
| Room server | `signaling/src/party.ts`, `signaling/src/party-protocol.ts` | Cloudflare Worker `netcode-signaling` (one Durable Object `Party` per party) |

The transport knows nothing about game rules. The room checks only what it needs to route safely: roster, leader, destination, encounter owners, raids and trades. Each client still validates every message it receives against the game's own data (`validateMessage` in `multiplayer-client.js`).

## Transport

```js
import { createParty, connectParty } from './netcode/party-client.js';

const created = await createParty({ serverUrl, version });             // POST /parties -> 6-character code
if (!created.ok) return showError(created.error);                       // every call returns { ok, data } | { ok: false, error: { code, message } }

const r = await connectParty({ serverUrl, code: created.data, version, name, appearance });  // WS /parties/:code/ws
if (!r.ok) return showError(r.error);                                   // codes: version, full, closed, name, rate, timeout, unreachable
const sock = r.data;                                                     // sock.you is your player id

sock.send({ t: 'state', ... });                                          // one JSON message to the room, max 16 KB
sock.on('message', (msg) => {});
sock.on('closed', ({ reason }) => {});                                   // 'closed' (you left), 'lost', or the room's error code
sock.close();
```

The creator joins its own party like everyone else and starts as the leader.

## Room server rules

- Up to 4 players. Every player must run the same game version as the party's creator.
- The leader picks the destination. If the leader leaves, the others stay and the next player becomes leader.
- One player per encounter owns the monster simulation. When the owner leaves, the room hands it on to the next player.
- Rate limit: 100 messages/s per socket, bursts up to 200. An encounter owner sends about 45 (monsters 20 Hz, own position 20 Hz, hits). Messages are JSON, at most 16 KB.
- A party code nobody joins within 60 s is released.

## Changing the server

Host and party routing lives in `signaling/src/party.ts`. In `signaling/`:

```
npm ci              # once
npm test            # vitest against a local Worker
npm run typecheck
npx wrangler deploy --dry-run
npx wrangler deploy
```

Deploy before releasing a game version that depends on the change. The Worker is shared by every game version, so keep it compatible with the version players are on.

## Test in the game

From the repo root:

- `npm run test:party` starts a local Worker (`wrangler dev`) and 3 game windows with fresh characters. It forms a party, enters a Goblin instance, checks that every player lands hits and gets attacked, then checks the leader handover.
- `npm run party` opens the windows for hand testing, using copies of your real save.
- Add `-- --remote` to either one to use the deployed Worker instead of a local one.
