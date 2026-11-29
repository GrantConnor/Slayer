import { ok, err } from './result.js';
import { encode, decode, createRateLimiter, MAX_STRIKES, FAST_BUFFER_LIMIT, RELIABLE_BUFFER_LIMIT } from './limits.js';

const HEARTBEAT_MS = 1000;
/** Silence for this long means the peer is gone. */
const SILENCE_MS = 5000;
/** A peer whose channels are not open by then is given up on. Covers the host's 15 s reconnect grace. */
export const CONNECT_TIMEOUT_MS = 20_000;

/** @typedef {'reliable' | 'fast'} Channel */
/** @typedef {'timeout' | 'disconnected' | 'misbehaving' | 'negotiation-failed' | 'connect-timeout'} GoneReason */
/** @typedef {(channel: Channel, msg: unknown) => import('./result.js').Result<unknown>} Validate */

/**
 * One RTCPeerConnection to one remote peer, with a `reliable` and a `fast` data channel.
 * It is the trust boundary: only envelopes that decode, fit the rate limit and pass `validate`
 * reach `onMessage`.
 *
 * @param {{
 *   iceServers: RTCIceServer[],
 *   forceRelay: boolean,
 *   ratePerSecond: number,
 *   validate: Validate,
 *   sendSignal: (data: import('./signaling-client.js').SignalData) => void,
 *   onOpen: () => void,
 *   onMessage: (channel: Channel, msg: unknown) => void,
 *   onRtt: (rttMs: number) => void,
 *   onGone: (reason: GoneReason) => void,
 * }} o
 */
export function createPeer(o) {
  const pc = new RTCPeerConnection({ iceServers: o.iceServers, iceTransportPolicy: o.forceRelay ? 'relay' : 'all' });
  // Negotiated channels: both sides create them with fixed ids, so the answerer needs no ondatachannel.
  /** @type {Record<Channel, RTCDataChannel>} */
  const channels = {
    reliable: pc.createDataChannel('reliable', { negotiated: true, id: 0, ordered: true }),
    fast: pc.createDataChannel('fast', { negotiated: true, id: 1, ordered: false, maxRetransmits: 0 }),
  };
  const limiter = createRateLimiter(o.ratePerSecond);
  /** @type {RTCIceCandidateInit[]} */
  const earlyCandidates = [];
  /** Signals are applied one at a time, in arrival order. */
  let signalChain = Promise.resolve();
  let open = false;
  let gone = false;
  let strikes = 0;
  let lastHeard = performance.now();
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let heartbeat;
  const connectTimer = setTimeout(() => finish('connect-timeout'), CONNECT_TIMEOUT_MS);

  pc.onicecandidate = (e) => {
    if (e.candidate && !gone) o.sendSignal({ candidate: e.candidate.toJSON() });
  };
  pc.onconnectionstatechange = () => {
    // 'disconnected' can recover on its own; the heartbeat decides. 'failed' does not recover without an ICE restart.
    if (pc.connectionState === 'failed') finish('disconnected');
  };

  for (const name of /** @type {Channel[]} */ (['reliable', 'fast'])) {
    const dc = channels[name];
    dc.onopen = () => {
      if (open || gone || channels.reliable.readyState !== 'open' || channels.fast.readyState !== 'open') return;
      open = true;
      clearTimeout(connectTimer);
      lastHeard = performance.now();
      heartbeat = setInterval(tick, HEARTBEAT_MS);
      o.onOpen();
    };
    dc.onclose = () => finish('disconnected');
    dc.onmessage = (e) => receive(name, e.data);
  }

  /** @param {Channel} channel @param {unknown} raw */
  function receive(channel, raw) {
    if (gone) return;
    if (!limiter.take()) return strike();
    const env = decode(raw);
    if (!env.ok) return strike();
    lastHeard = performance.now();
    const e = env.data;
    if (e.k === 'ping') return void sendEnvelope('fast', { k: 'pong', t: e.t });
    if (e.k === 'pong') {
      const rtt = performance.now() - e.t;
      // The timestamp is our own, echoed back; a peer can still lie about it, so keep it sane.
      if (rtt >= 0 && rtt <= SILENCE_MS) o.onRtt(Math.round(rtt));
      return;
    }
    const v = o.validate(channel, e.d);
    if (!v.ok) return strike();
    o.onMessage(channel, v.data);
  }

  function strike() {
    if (++strikes >= MAX_STRIKES) finish('misbehaving');
  }

  function tick() {
    if (performance.now() - lastHeard > SILENCE_MS) return finish('timeout');
    sendEnvelope('fast', { k: 'ping', t: performance.now() });
  }

  /**
   * @param {Channel} channel
   * @param {import('./limits.js').Envelope} env
   * @returns {import('./result.js').Result<{ dropped: boolean }>}
   */
  function sendEnvelope(channel, env) {
    if (gone) return err('session-closed', 'peer connection is closed');
    if (!open) return err('not-open', 'peer is not connected yet');
    const dc = channels[channel];
    if (!dc) return err('bad-channel', `unknown channel ${String(channel)}; use 'reliable' or 'fast'`);
    const text = encode(env);
    if (!text.ok) return text;
    if (dc.readyState !== 'open') return err('session-closed', 'channel is closed');
    // 'fast' carries state where only the newest matters: never let it queue behind a congested link.
    if (channel === 'fast' && dc.bufferedAmount > FAST_BUFFER_LIMIT) return ok({ dropped: true });
    if (channel === 'reliable' && dc.bufferedAmount > RELIABLE_BUFFER_LIMIT) {
      return err('backpressure', `reliable channel has ${dc.bufferedAmount} bytes waiting; slow down`);
    }
    dc.send(text.data);
    return ok({ dropped: false });
  }

  /** @param {import('./signaling-client.js').SignalData} data */
  async function applySignal(data) {
    if (gone) return;
    if (data.sdp) {
      try {
        await pc.setRemoteDescription(data.sdp);
        if (data.sdp.type === 'offer') {
          await pc.setLocalDescription();
          const local = /** @type {RTCSessionDescription} */ (pc.localDescription);
          o.sendSignal({ sdp: { type: local.type, sdp: local.sdp } });
        }
      } catch {
        return finish('negotiation-failed');
      }
      for (const c of earlyCandidates.splice(0)) await addCandidate(c);
    }
    if (data.candidate) {
      if (pc.remoteDescription) await addCandidate(data.candidate);
      else earlyCandidates.push(data.candidate);
    }
  }

  /** @param {RTCIceCandidateInit} c */
  async function addCandidate(c) {
    try {
      await pc.addIceCandidate(c);
    } catch {
      // One unusable candidate doesn't end the connection, but a stream of them is misbehaviour.
      strike();
    }
  }

  /** @param {GoneReason} reason */
  function finish(reason) {
    if (gone) return;
    teardown();
    o.onGone(reason);
  }

  function teardown() {
    gone = true;
    clearTimeout(connectTimer);
    clearInterval(heartbeat);
    pc.close();
  }

  return {
    /** Offerer only: creates and sends the offer. */
    async start() {
      try {
        await pc.setLocalDescription();
      } catch {
        return finish('negotiation-failed');
      }
      const local = /** @type {RTCSessionDescription} */ (pc.localDescription);
      if (!gone) o.sendSignal({ sdp: { type: local.type, sdp: local.sdp } });
    },
    /** @param {import('./signaling-client.js').SignalData} data */
    handleSignal(data) {
      signalChain = signalChain.then(() => applySignal(data));
    },
    /**
     * @param {Channel} channel
     * @param {unknown} msg
     */
    send(channel, msg) {
      return sendEnvelope(channel, { k: 'm', d: msg });
    },
    /**
     * Whether traffic goes straight between the players or through the TURN relay.
     * @returns {Promise<import('./result.js').Result<'direct' | 'relay'>>}
     */
    async route() {
      if (gone) return err('session-closed', 'peer connection is closed');
      const stats = await pc.getStats();
      /** @type {string | undefined} */
      let pairId;
      stats.forEach((s) => {
        if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
      });
      const pair = pairId ? stats.get(pairId) : undefined;
      if (!pair) return err('no-route', 'no candidate pair selected yet');
      const local = stats.get(pair.localCandidateId);
      const remote = stats.get(pair.remoteCandidateId);
      return ok(local?.candidateType === 'relay' || remote?.candidateType === 'relay' ? 'relay' : 'direct');
    },
    /** Closes without reporting `onGone`: the caller asked for it. */
    close() {
      if (!gone) teardown();
    },
  };
}
