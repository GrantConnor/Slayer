/**
 * WebSocket connection to a party room (protocol v2). The room is the server: every player connects
 * to it and it routes all messages, so there is no host, no WebRTC and no TURN relay.
 */
import { ok, err } from './result.js';

export const PARTY_PROTOCOL = 2;
const MAX_MESSAGE_BYTES = 16 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * @typedef {{
 *   'message': unknown,
 *   'closed': { reason: string },
 * }} PartyEvents
 *
 * @typedef {{
 *   you: string,
 *   send: (msg: object) => import('./result.js').Result<null>,
 *   on: <K extends keyof PartyEvents>(event: K, fn: (e: PartyEvents[K]) => void) => () => void,
 *   close: () => void,
 * }} PartySocket
 */

/**
 * Asks the server for a new party code. The caller then joins it like anyone else and becomes the leader.
 * @param {{ serverUrl: string, version: string }} o
 * @returns {Promise<import('./result.js').Result<string>>}
 */
export async function createParty({ serverUrl, version }) {
  let res;
  try {
    res = await fetch(new URL('/parties', serverUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version }),
    });
  } catch (e) {
    return err('unreachable', String(e));
  }
  const body = /** @type {any} */ (await res.json().catch(() => null));
  if (res.status !== 201 || typeof body?.code !== 'string') return err('rejected', body?.error ?? `HTTP ${res.status}`);
  return ok(body.code);
}

/**
 * Joins a party. Resolves once the room has welcomed us, or with the room's error (version, full, closed, name).
 * @param {{ serverUrl: string, code: string, version: string, name: string, appearance: object }} o
 * @returns {Promise<import('./result.js').Result<PartySocket>>}
 */
export function connectParty({ serverUrl, code, version, name, appearance }) {
  const url = new URL(`/parties/${encodeURIComponent(code)}/ws`, serverUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  /** @type {Map<string, Set<(e: any) => void>>} */
  const listeners = new Map();
  const emit = (/** @type {string} */ event, /** @type {unknown} */ payload) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(payload);
  };

  return new Promise((resolve) => {
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      return resolve(err('unreachable', String(e)));
    }
    const socket = ws;
    let welcomed = false;
    let closing = false;
    /** The last fatal error the room sent before closing us. */
    let lastError = /** @type {{ code: string, message: string } | null} */ (null);
    const timer = setTimeout(() => {
      if (welcomed) return;
      socket.close();
      resolve(err('timeout', 'the party server did not answer'));
    }, CONNECT_TIMEOUT_MS);

    socket.onopen = () => socket.send(JSON.stringify({ t: 'hello', protocol: PARTY_PROTOCOL, version, name, appearance }));
    socket.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(String(e.data));
      } catch {
        console.error('[party] server sent invalid JSON');
        return;
      }
      if (msg?.t === 'error') {
        lastError = { code: String(msg.code), message: String(msg.message) };
        console.error('[party] server error', lastError);
        return;
      }
      if (!welcomed) {
        if (msg?.t !== 'welcome' || typeof msg.you !== 'string') return;
        welcomed = true;
        clearTimeout(timer);
        resolve(ok(session(msg.you)));
        return;
      }
      emit('message', msg);
    };
    socket.onclose = (e) => {
      clearTimeout(timer);
      if (!welcomed) {
        resolve(lastError ? err(lastError.code, lastError.message) : err('unreachable', `connection closed (${e.code})`));
        return;
      }
      emit('closed', { reason: closing ? 'closed' : e.code === 1008 && lastError ? lastError.code : 'lost' });
    };

    /** @param {string} you @returns {PartySocket} */
    function session(you) {
      return {
        you,
        send(msg) {
          if (closing || socket.readyState !== WebSocket.OPEN) return err('session-closed', 'not connected to the party');
          const text = JSON.stringify(msg);
          if (new TextEncoder().encode(text).byteLength > MAX_MESSAGE_BYTES) return err('too-large', `message exceeds ${MAX_MESSAGE_BYTES} bytes`);
          socket.send(text);
          return ok(null);
        },
        on(event, fn) {
          let set = listeners.get(event);
          if (!set) listeners.set(event, (set = new Set()));
          set.add(fn);
          return () => void set.delete(fn);
        },
        close() {
          if (closing) return;
          closing = true;
          socket.close(1000);
        },
      };
    }
  });
}
