import { ok, err } from './result.js';

/** Signaling protocol version spoken by this client (see signaling/src/protocol.ts). */
export const PROTOCOL_VERSION = 1;
/** How long the room keeps a host's seat after its socket drops. */
export const HOST_GRACE_MS = 15_000;
const HELLO_TIMEOUT_MS = 10_000;

/**
 * @typedef {{ sdp?: RTCSessionDescriptionInit, candidate?: RTCIceCandidateInit }} SignalData
 * @typedef {{ t: 'welcome', you: string, hostId: string, peers: string[], iceServers: RTCIceServer[], turnAvailable: boolean, resumeToken: string }} Welcome
 * @typedef {Welcome
 *   | { t: 'peer-joined', peerId: string }
 *   | { t: 'peer-left', peerId: string }
 *   | { t: 'signal', from: string, data: SignalData }
 *   | { t: 'host-reconnecting', until: number }
 *   | { t: 'host-back' }
 *   | { t: 'room-closed', reason: 'host-left' | 'host-closed' }
 *   | { t: 'error', code: string, message: string }} ServerMessage
 */

/**
 * POST /rooms. Reserves a room code; the host must connect within a minute or it is released.
 * @param {{ signalingUrl: string, gameId: string, version: string, maxPlayers: number }} o
 * @returns {Promise<import('./result.js').Result<{ code: string }>>}
 */
export async function createRoom({ signalingUrl, gameId, version, maxPlayers }) {
  let res;
  try {
    res = await fetch(new URL('/rooms', signalingUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ gameId, version, maxPlayers }),
    });
  } catch (e) {
    return err('unreachable', `signaling server unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  let body;
  try {
    body = await res.json();
  } catch {
    return err('unreachable', `signaling server sent a non-JSON reply (HTTP ${res.status})`);
  }
  if (!res.ok) return err('rejected', `could not create a room (HTTP ${res.status}): ${str(body?.error) ?? 'no reason given'}`);
  if (typeof body?.code !== 'string') return err('unreachable', 'signaling server reply has no room code');
  return ok({ code: body.code });
}

/**
 * Opens the room socket, says hello and waits for `welcome`.
 * After that, every server message goes to `onMessage`, and the socket closing goes to `onClose` once.
 *
 * @param {{
 *   signalingUrl: string, code: string, gameId: string, version: string,
 *   role: 'host' | 'guest', resumeToken?: string,
 *   onMessage: (m: ServerMessage) => void,
 *   onClose: (e: { code: number, lastError: string | null }) => void,
 * }} o
 * @returns {Promise<import('./result.js').Result<{ welcome: Welcome, send: (m: object) => void, close: (code: number) => void }>>}
 */
export function connectSignaling(o) {
  const url = new URL(`/rooms/${encodeURIComponent(o.code)}/ws`, o.signalingUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('gameId', o.gameId);

  return new Promise((resolve) => {
    /** @type {WebSocket} */
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      resolve(err('bad-options', `bad signaling URL: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    let welcomed = false;
    /** @type {string | null} */
    let lastError = null;
    /** @type {import('./result.js').NetError | null} */
    let refusal = null;

    const timer = setTimeout(() => {
      refusal = { code: 'unreachable', message: 'signaling server did not answer hello' };
      ws.close(1000);
    }, HELLO_TIMEOUT_MS);

    ws.onopen = () => {
      /** @type {Record<string, unknown>} */
      const hello = { t: 'hello', protocol: PROTOCOL_VERSION, gameId: o.gameId, version: o.version, role: o.role };
      if (o.resumeToken) hello.resumeToken = o.resumeToken;
      ws.send(JSON.stringify(hello));
    };

    ws.onmessage = (e) => {
      const parsed = parseServerMessage(e.data);
      if (!parsed.ok) {
        // A server that speaks something else is not one we can work with.
        refusal = parsed.error;
        ws.close(1000);
        return;
      }
      const m = parsed.data;
      if (m.t === 'error') lastError = m.code;
      if (welcomed) return o.onMessage(m);

      if (m.t === 'welcome') {
        welcomed = true;
        clearTimeout(timer);
        resolve(
          ok({
            welcome: m,
            send: (msg) => {
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
            },
            close: (code) => ws.close(code),
          }),
        );
      } else if (m.t === 'error') {
        refusal = { code: m.code, message: m.message };
      }
      // Anything else before welcome (none expected) is ignored: the room has not admitted us yet.
    };

    ws.onclose = (e) => {
      clearTimeout(timer);
      if (welcomed) return o.onClose({ code: e.code, lastError });
      resolve(err(refusal?.code ?? 'unreachable', refusal?.message ?? `signaling socket closed (code ${e.code})`));
    };
  });
}

/**
 * The signaling server relays other peers' SDP and candidates, so its messages are checked like any input.
 * @param {unknown} raw
 * @returns {import('./result.js').Result<ServerMessage>}
 */
export function parseServerMessage(raw) {
  if (typeof raw !== 'string') return err('bad-message', 'signaling sent a binary frame');
  let m;
  try {
    m = JSON.parse(raw);
  } catch {
    return err('bad-message', 'signaling sent invalid JSON');
  }
  const bad = (/** @type {string} */ why) => err('bad-message', `signaling sent a malformed ${str(m?.t) ?? 'message'}: ${why}`);
  if (typeof m !== 'object' || m === null) return bad('not an object');

  switch (m.t) {
    case 'welcome':
      if (![m.you, m.hostId, m.resumeToken].every(isId)) return bad('ids');
      if (!Array.isArray(m.peers) || !m.peers.every(isId)) return bad('peers');
      if (!Array.isArray(m.iceServers) || !m.iceServers.every(isIceServer)) return bad('iceServers');
      if (typeof m.turnAvailable !== 'boolean') return bad('turnAvailable');
      return ok({ t: 'welcome', you: m.you, hostId: m.hostId, peers: m.peers, iceServers: m.iceServers, turnAvailable: m.turnAvailable, resumeToken: m.resumeToken });
    case 'peer-joined':
    case 'peer-left':
      return isId(m.peerId) ? ok({ t: m.t, peerId: m.peerId }) : bad('peerId');
    case 'signal': {
      if (!isId(m.from)) return bad('from');
      const data = parseSignalData(m.data);
      return data ? ok({ t: 'signal', from: m.from, data }) : bad('data');
    }
    case 'host-reconnecting':
      return typeof m.until === 'number' ? ok({ t: 'host-reconnecting', until: m.until }) : bad('until');
    case 'host-back':
      return ok({ t: 'host-back' });
    case 'room-closed':
      return m.reason === 'host-left' || m.reason === 'host-closed' ? ok({ t: 'room-closed', reason: m.reason }) : bad('reason');
    case 'error':
      return typeof m.code === 'string' && typeof m.message === 'string' ? ok({ t: 'error', code: m.code, message: m.message }) : bad('code');
    default:
      return bad('unknown type');
  }
}

/**
 * Keeps only the fields RTCPeerConnection needs, with the types it expects.
 * @param {unknown} d
 * @returns {SignalData | null}
 */
function parseSignalData(d) {
  if (typeof d !== 'object' || d === null) return null;
  /** @type {any} */
  const v = d;
  /** @type {SignalData} */
  const out = {};
  if (v.sdp !== undefined) {
    if (!['offer', 'answer', 'pranswer', 'rollback'].includes(v.sdp?.type)) return null;
    if (v.sdp.sdp !== undefined && typeof v.sdp.sdp !== 'string') return null;
    out.sdp = { type: v.sdp.type, sdp: v.sdp.sdp };
  }
  if (v.candidate !== undefined) {
    const c = v.candidate;
    if (typeof c?.candidate !== 'string') return null;
    if (c.sdpMid != null && typeof c.sdpMid !== 'string') return null;
    if (c.sdpMLineIndex != null && typeof c.sdpMLineIndex !== 'number') return null;
    if (c.usernameFragment != null && typeof c.usernameFragment !== 'string') return null;
    out.candidate = { candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null };
    if (c.usernameFragment != null) out.candidate.usernameFragment = c.usernameFragment;
  }
  return out.sdp || out.candidate ? out : null;
}

/** @param {unknown} v */
const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 64;

/** @param {any} s */
function isIceServer(s) {
  if (typeof s !== 'object' || s === null) return false;
  const urlsOk = typeof s.urls === 'string' || (Array.isArray(s.urls) && s.urls.every((/** @type {unknown} */ u) => typeof u === 'string'));
  return urlsOk && (s.username === undefined || typeof s.username === 'string') && (s.credential === undefined || typeof s.credential === 'string');
}

/** @param {unknown} v */
const str = (v) => (typeof v === 'string' ? v : undefined);
