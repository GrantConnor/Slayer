import { ok, err } from './result.js';

/** Largest encoded message, in bytes, either direction. */
export const MAX_MESSAGE_BYTES = 16 * 1024;
/** Default cap on incoming messages per peer per second (heartbeats included). */
export const DEFAULT_RATE_PER_SECOND = 60;
/** Invalid messages tolerated from one peer before it is dropped. */
export const MAX_STRIKES = 20;
/** A `fast` send is dropped, not queued, while this many bytes are still waiting to go out. */
export const FAST_BUFFER_LIMIT = 16 * 1024;
/** A `reliable` send fails with `backpressure` while this many bytes are still waiting to go out. */
export const RELIABLE_BUFFER_LIMIT = 1024 * 1024;

/**
 * Wire envelope inside a data channel. `m` carries a game message; `ping`/`pong` are the heartbeat.
 * @typedef {{ k: 'm', d: unknown } | { k: 'ping', t: number } | { k: 'pong', t: number }} Envelope
 */

const utf8 = new TextEncoder();

/**
 * @param {Envelope} env
 * @returns {import('./result.js').Result<string>}
 */
export function encode(env) {
  let text;
  try {
    text = JSON.stringify(env);
  } catch (e) {
    // Cycles and BigInts are the only ways JSON.stringify fails.
    return err('unencodable', `message cannot be encoded as JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const bytes = utf8.encode(text).byteLength;
  if (bytes > MAX_MESSAGE_BYTES) return err('too-large', `message is ${bytes} bytes; the limit is ${MAX_MESSAGE_BYTES}`);
  return ok(text);
}

/**
 * Decodes an incoming frame. Everything from a peer is untrusted until this returns ok.
 * @param {unknown} raw
 * @returns {import('./result.js').Result<Envelope>}
 */
export function decode(raw) {
  if (typeof raw !== 'string') return err('bad-message', 'binary frames are not supported');
  // A UTF-16 code unit encodes to at most 3 UTF-8 bytes, so short strings skip the exact count.
  if (raw.length * 3 > MAX_MESSAGE_BYTES && utf8.encode(raw).byteLength > MAX_MESSAGE_BYTES) {
    return err('too-large', 'message exceeds the size limit');
  }
  let v;
  try {
    v = JSON.parse(raw);
  } catch {
    return err('bad-message', 'invalid JSON');
  }
  if (typeof v !== 'object' || v === null) return err('bad-message', 'envelope must be an object');
  if (v.k === 'm') return ok({ k: 'm', d: v.d });
  if ((v.k === 'ping' || v.k === 'pong') && typeof v.t === 'number' && Number.isFinite(v.t)) return ok({ k: v.k, t: v.t });
  return err('bad-message', 'unknown envelope');
}

/**
 * Token bucket: `ratePerSecond` sustained, bursts up to the same amount.
 * @param {number} ratePerSecond
 */
export function createRateLimiter(ratePerSecond) {
  let tokens = ratePerSecond;
  let at = performance.now();
  return {
    /** @returns {boolean} false when the message should be refused. */
    take() {
      const now = performance.now();
      tokens = Math.min(ratePerSecond, tokens + ((now - at) / 1000) * ratePerSecond);
      at = now;
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    },
  };
}
