/**
 * Reusable WebRTC netcode for host-authoritative games: star topology, one host, up to 7 guests.
 * Game-agnostic by rule: nothing in this folder may know what game is using it.
 */
import { ok, err } from './result.js';
import { DEFAULT_RATE_PER_SECOND } from './limits.js';
import { createRoom, connectSignaling, HOST_GRACE_MS } from './signaling-client.js';
import { createPeer } from './peer.js';

export { MAX_MESSAGE_BYTES } from './limits.js';

const MAX_PLAYERS = 8;
const RECONNECT_EVERY_MS = 1000;
const LINK_LOSS_SETTLE_MS = 1000;
const ROOM_CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;
const GAME_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * @typedef {import('./peer.js').Channel} Channel
 * @typedef {import('./peer.js').Validate} Validate
 * @typedef {'closed' | 'host-left' | 'host-closed' | 'signaling-lost' | import('./peer.js').GoneReason} CloseReason
 * @typedef {'left' | import('./peer.js').GoneReason} LeaveReason
 * @typedef {{
 *   'peer-joined': { peerId: string },
 *   'peer-left': { peerId: string, reason: LeaveReason },
 *   'message': { from: string, channel: Channel, msg: unknown },
 *   'status': { state: 'connecting' | 'connected' | 'reconnecting' | 'closed', rttMs?: number, peerId?: string },
 *   'closed': { reason: CloseReason },
 * }} Events
 *
 * @typedef {{
 *   signalingUrl: string,
 *   gameId: string,
 *   version: string,
 *   validate: Validate,
 *   ratePerSecond?: number,
 *   forceRelay?: boolean,
 * }} CommonOptions
 *
 * @typedef {{
 *   code: string,
 *   you: string,
 *   hostId: string,
 *   isHost: boolean,
 *   turnAvailable: boolean,
 *   peers: () => string[],
 *   send: (peerId: string, channel: Channel, msg: unknown) => import('./result.js').Result<{ dropped: boolean }>,
 *   broadcast: (channel: Channel, msg: unknown) => import('./result.js').Result<{ sent: number, dropped: number }>,
 *   on: <K extends keyof Events>(event: K, fn: (e: Events[K]) => void) => () => void,
 *   route: (peerId: string) => Promise<import('./result.js').Result<'direct' | 'relay'>>,
 *   close: () => void,
 * }} Session
 */

/**
 * Creates a room and becomes its host. Resolves once the room has admitted the host;
 * guests then arrive as 'peer-joined' events.
 *
 * @param {CommonOptions & { maxPlayers?: number }} opts  maxPlayers counts the host (2–8, default 4).
 * @returns {Promise<import('./result.js').Result<Session>>}
 */
export async function hostRoom(opts) {
  const checked = checkCommon(opts);
  if (!checked.ok) return checked;
  const maxPlayers = opts.maxPlayers ?? 4;
  if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > MAX_PLAYERS) {
    return err('bad-options', `maxPlayers must be an integer from 2 to ${MAX_PLAYERS}`);
  }

  const created = await createRoom({ signalingUrl: opts.signalingUrl, gameId: opts.gameId, version: opts.version, maxPlayers });
  if (!created.ok) return created;
  const code = created.data.code;

  const emitter = createEmitter();
  /** @type {Map<string, { peer: ReturnType<typeof createPeer>, joined: boolean }>} */
  const peers = new Map();
  let closed = false;
  /** @type {Awaited<ReturnType<typeof connectSignaling>> & { ok: true }} */
  let signaling;

  /** @param {string} peerId */
  function startPeer(peerId) {
    dropPeer(peerId, 'left');
    const peer = createPeer({
      iceServers: welcome.iceServers,
      forceRelay: opts.forceRelay ?? false,
      ratePerSecond: opts.ratePerSecond ?? DEFAULT_RATE_PER_SECOND,
      validate: opts.validate,
      sendSignal: (data) => signaling.data.send({ t: 'signal', to: peerId, data }),
      onOpen: () => {
        entry.joined = true;
        emitter.emit('peer-joined', { peerId });
        emitter.emit('status', { state: 'connected', peerId });
      },
      onMessage: (channel, msg) => emitter.emit('message', { from: peerId, channel, msg }),
      onRtt: (rttMs) => emitter.emit('status', { state: 'connected', rttMs, peerId }),
      onGone: (reason) => {
        peers.delete(peerId);
        if (entry.joined) emitter.emit('peer-left', { peerId, reason });
      },
    });
    const entry = { peer, joined: false };
    peers.set(peerId, entry);
    void peer.start();
  }

  /** @param {string} peerId @param {LeaveReason} reason */
  function dropPeer(peerId, reason) {
    const entry = peers.get(peerId);
    if (!entry) return;
    peers.delete(peerId);
    entry.peer.close();
    if (entry.joined) emitter.emit('peer-left', { peerId, reason });
  }

  /** @param {import('./signaling-client.js').ServerMessage} m */
  function onSignalingMessage(m) {
    if (m.t === 'peer-joined') startPeer(m.peerId);
    else if (m.t === 'peer-left') dropPeer(m.peerId, 'left');
    else if (m.t === 'signal') peers.get(m.from)?.peer.handleSignal(m.data);
    else if (m.t === 'room-closed') shutdown(m.reason);
    // 'error' after welcome is non-fatal (a fatal one closes the socket); onClose reports the last one.
  }

  /** @param {{ code: number, lastError: string | null }} e */
  function onSignalingClose(e) {
    if (closed) return;
    // 1000 from the room means it closed (room-closed came first); 1008 means we were thrown out.
    if (e.code === 1000) return shutdown('host-left');
    if (e.code === 1008) return shutdown('signaling-lost');
    void reconnect();
  }

  /**
   * The room holds the host's seat for HOST_GRACE_MS. Peer connections don't depend on signaling,
   * so games keep running while this retries.
   */
  async function reconnect() {
    emitter.emit('status', { state: 'reconnecting' });
    const deadline = performance.now() + HOST_GRACE_MS;
    while (!closed && performance.now() < deadline) {
      const r = await connectSignaling({
        signalingUrl: opts.signalingUrl, code, gameId: opts.gameId, version: opts.version,
        role: 'host', resumeToken: welcome.resumeToken,
        onMessage: onSignalingMessage, onClose: onSignalingClose,
      });
      if (closed) {
        if (r.ok) r.data.close(1000);
        return;
      }
      if (r.ok) {
        signaling = r;
        // Guests who left while we were away get no peer-left; guests who arrived get no peer-joined.
        const present = new Set(r.data.welcome.peers);
        for (const id of [...peers.keys()]) if (!present.has(id)) dropPeer(id, 'left');
        for (const id of present) if (!peers.has(id)) startPeer(id);
        emitter.emit('status', { state: 'connected' });
        return;
      }
      if (r.error.code !== 'unreachable') return shutdown('host-left'); // seat is gone (bad token or room closed)
      await sleep(RECONNECT_EVERY_MS);
    }
    if (!closed) shutdown('signaling-lost');
  }

  /** @param {CloseReason} reason */
  function shutdown(reason) {
    if (closed) return;
    closed = true;
    for (const { peer } of peers.values()) peer.close();
    peers.clear();
    signaling.data.close(1000);
    emitter.emit('status', { state: 'closed' });
    emitter.emit('closed', { reason });
  }

  const first = await connectSignaling({
    signalingUrl: opts.signalingUrl, code, gameId: opts.gameId, version: opts.version,
    role: 'host', onMessage: onSignalingMessage, onClose: onSignalingClose,
  });
  if (!first.ok) return first;
  signaling = first;
  const welcome = first.data.welcome;

  /** @type {Session} */
  const session = {
    code,
    you: welcome.you,
    hostId: welcome.you,
    isHost: true,
    turnAvailable: welcome.turnAvailable,
    peers: () => [...peers].filter(([, e]) => e.joined).map(([id]) => id),
    send(peerId, channel, msg) {
      if (closed) return err('session-closed', 'session is closed');
      const entry = peers.get(peerId);
      if (!entry?.joined) return err('unknown-peer', `no connected peer ${peerId}`);
      return entry.peer.send(channel, msg);
    },
    broadcast(channel, msg) {
      if (closed) return err('session-closed', 'session is closed');
      let sent = 0;
      let dropped = 0;
      for (const entry of peers.values()) {
        if (!entry.joined) continue;
        const r = entry.peer.send(channel, msg);
        if (!r.ok) return r; // too-large / unencodable / bad-channel / backpressure: the caller must act
        if (r.data.dropped) dropped++;
        else sent++;
      }
      return ok({ sent, dropped });
    },
    on: emitter.on,
    async route(peerId) {
      const entry = peers.get(peerId);
      if (!entry?.joined) return err('unknown-peer', `no connected peer ${peerId}`);
      return entry.peer.route();
    },
    close: () => shutdown('closed'),
  };
  return ok(session);
}

/**
 * Joins a room as a guest. Resolves once the direct connection to the host is open.
 *
 * @param {CommonOptions & { code: string }} opts
 * @returns {Promise<import('./result.js').Result<Session>>}
 */
export async function joinRoom(opts) {
  const checked = checkCommon(opts);
  if (!checked.ok) return checked;
  const code = typeof opts.code === 'string' ? opts.code.trim().toUpperCase() : '';
  if (!ROOM_CODE.test(code)) return err('bad-options', 'room code must be 6 characters');

  const emitter = createEmitter();
  let closed = false;
  let connected = false;
  /** @type {(r: import('./result.js').Result<null>) => void} */
  let settle = () => {};
  const ready = new Promise((resolve) => (settle = resolve));

  /** @param {CloseReason} reason */
  function shutdown(reason) {
    if (closed) return;
    closed = true;
    peer?.close();
    signaling?.data.close(1000);
    if (!connected) return settle(err(reason, `could not connect to the host: ${reason}`));
    emitter.emit('status', { state: 'closed' });
    emitter.emit('closed', { reason });
  }

  /** @type {ReturnType<typeof createPeer> | undefined} */
  let peer;
  /** @type {(Awaited<ReturnType<typeof connectSignaling>> & { ok: true }) | undefined} */
  let signaling;

  const sig = await connectSignaling({
    signalingUrl: opts.signalingUrl, code, gameId: opts.gameId, version: opts.version, role: 'guest',
    onMessage: (m) => {
      if (m.t === 'signal' && m.from === hostId) peer?.handleSignal(m.data);
      else if (m.t === 'room-closed') shutdown(m.reason);
      // host-reconnecting / host-back: the direct link to the host doesn't depend on signaling.
    },
    // Guests can't resume a seat, and the host drops a guest whose signaling socket closes.
    onClose: () => shutdown('signaling-lost'),
  });
  if (!sig.ok) return sig;
  signaling = sig;
  const { welcome } = sig.data;
  const hostId = welcome.hostId;

  peer = createPeer({
    iceServers: welcome.iceServers,
    forceRelay: opts.forceRelay ?? false,
    ratePerSecond: opts.ratePerSecond ?? DEFAULT_RATE_PER_SECOND,
    validate: opts.validate,
    sendSignal: (data) => sig.data.send({ t: 'signal', to: hostId, data }),
    onOpen: () => {
      connected = true;
      settle(ok(null));
    },
    onMessage: (channel, msg) => emitter.emit('message', { from: hostId, channel, msg }),
    onRtt: (rttMs) => emitter.emit('status', { state: 'connected', rttMs, peerId: hostId }),
    onGone: (reason) => {
      // A host closing the room drops the direct link before 'room-closed' can arrive through
      // signaling. Wait briefly so the guest learns the real reason.
      if (connected && reason === 'disconnected') setTimeout(() => shutdown(reason), LINK_LOSS_SETTLE_MS);
      else shutdown(reason);
    },
  });
  const p = peer;

  const r = await ready;
  if (!r.ok) return r;

  /** @type {Session} */
  const session = {
    code,
    you: welcome.you,
    hostId,
    isHost: false,
    turnAvailable: welcome.turnAvailable,
    peers: () => (closed ? [] : [hostId]),
    send(peerId, channel, msg) {
      if (closed) return err('session-closed', 'session is closed');
      if (peerId !== hostId) return err('unknown-peer', 'guests can only send to the host');
      return p.send(channel, msg);
    },
    broadcast: () => err('not-host', 'only the host can broadcast'),
    on: emitter.on,
    async route(peerId) {
      if (closed) return err('session-closed', 'session is closed');
      if (peerId !== hostId) return err('unknown-peer', 'guests are only connected to the host');
      return p.route();
    },
    close: () => shutdown('closed'),
  };
  return ok(session);
}

/** @param {CommonOptions} o @returns {import('./result.js').Result<null>} */
function checkCommon(o) {
  if (typeof o !== 'object' || o === null) return err('bad-options', 'options object required');
  try {
    const u = new URL(o.signalingUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return err('bad-options', 'signalingUrl must be http(s)');
  } catch {
    return err('bad-options', 'signalingUrl must be a URL');
  }
  if (typeof o.gameId !== 'string' || !GAME_ID.test(o.gameId)) {
    return err('bad-options', 'gameId must be lowercase letters, digits and dashes (max 32)');
  }
  if (typeof o.version !== 'string' || o.version.length < 1 || o.version.length > 64) {
    return err('bad-options', 'version must be a string of 1 to 64 characters');
  }
  if (typeof o.validate !== 'function') return err('bad-options', 'validate(channel, msg) is required');
  if (o.ratePerSecond !== undefined && !(Number.isFinite(o.ratePerSecond) && o.ratePerSecond >= 1)) {
    return err('bad-options', 'ratePerSecond must be a number of at least 1');
  }
  return ok(null);
}

function createEmitter() {
  /** @type {Map<string, Set<(e: any) => void>>} */
  const listeners = new Map();
  return {
    /**
     * @template {keyof Events} K
     * @param {K} event
     * @param {(e: Events[K]) => void} fn
     * @returns {() => void} unsubscribe
     */
    on(event, fn) {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(fn);
      return () => void set.delete(fn);
    },
    /**
     * @template {keyof Events} K
     * @param {K} event
     * @param {Events[K]} payload
     */
    emit(event, payload) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(payload);
    },
  };
}

/** @param {number} ms */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
