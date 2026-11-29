// Loopback test: a host and guests in one page (each in its own iframe) against a real signaling server.
// Results go to the page and to window.__results; window.__done is set when the run ends.

const params = new URLSearchParams(location.search);
const signalingUrl = params.get('signal') ?? 'http://127.0.0.1:8787';
const runRelay = params.get('relay') === '1';
const gameId = 'loopback-test';
const version = '1';

/** @type {(ch: string, m: any) => any} */
const validate = (_ch, m) =>
  m !== null && typeof m === 'object' && !m.bad ? { ok: true, data: m } : { ok: false, error: { code: 'invalid', message: 'rejected' } };

const logEl = /** @type {HTMLElement} */ (document.getElementById('log'));
/** @type {{ name: string, status: 'pass' | 'fail' | 'skip', detail: string }[]} */
const results = [];
/** @type {Record<string, unknown>} */
const notes = {};

function line(cls, text) {
  const span = document.createElement('span');
  span.className = cls;
  span.textContent = text + '\n';
  logEl.append(span);
}

class Skip extends Error {}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A fresh iframe with its own copy of the module. */
async function realm() {
  const frame = document.createElement('iframe');
  frame.src = 'realm.html';
  const ready = new Promise((resolve) => frame.addEventListener('load', () => {
    const w = /** @type {any} */ (frame.contentWindow);
    if (w.netcode) resolve(w);
    else w.addEventListener('netcode-ready', () => resolve(w), { once: true });
  }));
  document.body.append(frame);
  const w = await ready;
  cleanups.push(() => frame.remove());
  return w;
}

/** @type {(() => void)[]} */
let cleanups = [];

function unwrap(r, what) {
  assert(r.ok, `${what} failed: ${r.ok ? '' : `${r.error.code}: ${r.error.message}`}`);
  return r.data;
}

/** Resolves with the first event payload matching pred, or rejects after timeoutMs. */
function waitFor(session, event, pred = () => true, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`timed out waiting for '${event}'`));
    }, timeoutMs);
    const off = session.on(event, (e) => {
      if (!pred(e)) return;
      clearTimeout(timer);
      off();
      resolve(e);
    });
  });
}

/** Host + one guest, connected. */
async function pair(hostOpts = {}, guestOpts = {}) {
  const hw = await realm();
  const gw = await realm();
  const host = unwrap(await hw.netcode.hostRoom({ signalingUrl, gameId, version, validate, ...hostOpts }), 'hostRoom');
  cleanups.push(() => host.close());
  const joined = waitFor(host, 'peer-joined');
  const guest = unwrap(await gw.netcode.joinRoom({ signalingUrl, gameId, version, validate, code: host.code, ...guestOpts }), 'joinRoom');
  cleanups.push(() => guest.close());
  await joined;
  return { host, guest, hw, gw };
}

const tests = {
  async 'reliable round trip, in order, direct route'() {
    const { host, guest } = await pair();
    assert(host.peers().length === 1 && host.peers()[0] === guest.you, 'host.peers() lists the guest');
    assert(guest.peers()[0] === host.you, 'guest.peers() lists the host');
    host.on('message', ({ from, channel, msg }) => host.send(from, channel, { echo: msg.n }));
    const got = [];
    const done = new Promise((resolve) => guest.on('message', ({ msg }) => {
      got.push(msg.echo);
      if (got.length === 50) resolve(null);
    }));
    for (let n = 0; n < 50; n++) unwrap(guest.send(host.you, 'reliable', { n }), 'send');
    await Promise.race([done, sleep(5000)]);
    assert(got.length === 50, `got ${got.length}/50 echoes`);
    assert(got.every((v, i) => v === i), 'echoes arrive in order');
    const route = unwrap(await guest.route(host.you), 'route');
    notes.loopbackRoute = route;
    assert(route === 'direct', `route is ${route}`);
  },

  async 'fast channel drops instead of queueing; reliable reports backpressure'() {
    const { host, guest } = await pair({ ratePerSecond: 1_000_000 });
    let received = 0;
    host.on('message', ({ channel }) => channel === 'fast' && received++);
    const payload = 'x'.repeat(15_000);
    let sent = 0;
    let dropped = 0;
    for (let i = 0; i < 400; i++) {
      const r = unwrap(guest.send(host.you, 'fast', { payload }), 'fast send');
      if (r.dropped) dropped++;
      else sent++;
    }
    assert(dropped > 0, 'a burst on fast drops some sends');
    await sleep(1500);
    assert(received <= sent, `host got ${received} of ${sent} sent`);
    notes.fastBurst = { attempted: 400, sent, dropped, received };

    let backpressure = false;
    for (let i = 0; i < 400 && !backpressure; i++) {
      const r = guest.send(host.you, 'reliable', { payload });
      if (!r.ok) {
        assert(r.error.code === 'backpressure', `unexpected ${r.error.code}`);
        backpressure = true;
      }
    }
    assert(backpressure, 'a burst on reliable reports backpressure instead of queueing without bound');
  },

  async 'oversized and unencodable messages are refused at send'() {
    const { host, guest } = await pair();
    const big = guest.send(host.you, 'reliable', { s: 'x'.repeat(17_000) });
    assert(!big.ok && big.error.code === 'too-large', 'too-large');
    const cyc = {};
    cyc.self = cyc;
    const bad = guest.send(host.you, 'reliable', cyc);
    assert(!bad.ok && bad.error.code === 'unencodable', 'unencodable');
    const ch = guest.send(host.you, /** @type {any} */ ('nope'), {});
    assert(!ch.ok && ch.error.code === 'bad-channel', 'bad-channel');
    const other = host.send('nobody', 'reliable', {});
    assert(!other.ok && other.error.code === 'unknown-peer', 'unknown-peer');
    const bc = guest.broadcast('reliable', {});
    assert(!bc.ok && bc.error.code === 'not-host', 'guest broadcast refused');
  },

  async 'validation rejects bad messages, then drops a misbehaving peer'() {
    const { host, guest } = await pair();
    const got = [];
    host.on('message', ({ msg }) => got.push(msg));
    for (let i = 0; i < 5; i++) guest.send(host.you, 'reliable', { bad: true });
    guest.send(host.you, 'reliable', 'not an object');
    guest.send(host.you, 'reliable', { good: 1 });
    await sleep(500);
    assert(got.length === 1 && got[0].good === 1, `only the valid message is delivered (got ${JSON.stringify(got)})`);

    const left = waitFor(host, 'peer-left');
    const guestClosed = waitFor(guest, 'closed');
    for (let i = 0; i < 20; i++) guest.send(host.you, 'reliable', { bad: true });
    const e = await left;
    assert(e.reason === 'misbehaving', `peer-left reason ${e.reason}`);
    await guestClosed;
    assert(host.peers().length === 0, 'host no longer lists the guest');
  },

  async 'incoming rate limit drops a flooding peer'() {
    const { host, guest } = await pair();
    let received = 0;
    host.on('message', () => received++);
    const left = waitFor(host, 'peer-left');
    for (let i = 0; i < 150; i++) guest.send(host.you, 'reliable', { i });
    const e = await left;
    assert(e.reason === 'misbehaving', `peer-left reason ${e.reason}`);
    assert(received <= 61, `host delivered ${received} messages from a 150-message burst`);
  },

  async 'heartbeat reports RTT on both sides'() {
    const { host, guest } = await pair();
    const [h, g] = await Promise.all([
      waitFor(host, 'status', (e) => e.rttMs !== undefined, 4000),
      waitFor(guest, 'status', (e) => e.rttMs !== undefined, 4000),
    ]);
    assert(h.peerId === guest.you && g.peerId === host.you, 'status names the peer');
    notes.loopbackRttMs = { host: h.rttMs, guest: g.rttMs };
    assert(h.rttMs >= 0 && h.rttMs < 1000 && g.rttMs >= 0 && g.rttMs < 1000, 'RTT is sane');
  },

  async 'silent peer is detected as disconnected'() {
    const { host, guest, gw } = await pair();
    const left = waitFor(host, 'peer-left', () => true, 9000);
    const guestClosed = waitFor(guest, 'closed', () => true, 12_000);
    const t0 = performance.now();
    gw.RTCDataChannel.prototype.send = () => {}; // the guest goes silent but its connection stays up
    const e = await left;
    const after = Math.round(performance.now() - t0);
    notes.silenceDetectedAfterMs = after;
    assert(e.reason === 'timeout', `peer-left reason ${e.reason}`);
    assert(after >= 4500, `detected after ${after} ms (expected ~5-6 s)`);
    const c = await guestClosed;
    assert(c.reason === 'disconnected', `guest closed with ${c.reason}`);
  },

  async 'host signaling drop: reconnects within grace, peers survive, new guests can join'() {
    const { host, guest, hw } = await pair();
    const reconnecting = waitFor(host, 'status', (e) => e.state === 'reconnecting' && !e.peerId);
    const back = waitFor(host, 'status', (e) => e.state === 'connected' && !e.peerId);
    hw.sockets[0].close(4001, 'simulated drop'); // not 1000, so the room holds the seat
    await reconnecting;
    await back;
    assert(hw.sockets.length >= 2, 'a new signaling socket was opened');

    host.on('message', ({ from, msg }) => host.send(from, 'reliable', { echo: msg.n }));
    const echo = waitFor(guest, 'message', ({ msg }) => msg.echo === 7);
    guest.send(host.you, 'reliable', { n: 7 });
    await echo;

    const g2w = await realm();
    const joined = waitFor(host, 'peer-joined');
    const g2 = unwrap(await g2w.netcode.joinRoom({ signalingUrl, gameId, version, validate, code: host.code }), 'second join');
    cleanups.push(() => g2.close());
    await joined;
    assert(host.peers().length === 2, `host lists ${host.peers().length} peers`);
  },

  async 'host close reaches guests as host-closed; guest leave reaches host'() {
    const { host, guest, gw } = await pair();
    const g2w = await realm();
    const j = waitFor(host, 'peer-joined');
    const g2 = unwrap(await g2w.netcode.joinRoom({ signalingUrl, gameId, version, validate, code: host.code }), 'second join');
    await j;

    const left = waitFor(host, 'peer-left', (e) => e.peerId === g2.you);
    g2.close();
    await left;
    assert(host.peers().length === 1, 'host lists one peer after a guest leaves');

    const closed = waitFor(guest, 'closed', () => true, 5000);
    host.close();
    const e = await closed;
    assert(e.reason === 'host-closed', `guest closed with ${e.reason}`);
    const after = guest.send(host.you, 'reliable', {});
    assert(!after.ok && after.error.code === 'session-closed', 'send after close is refused');
    void gw;
  },

  async 'join errors: wrong version, unknown room, full room, bad options'() {
    const hw = await realm();
    const gw = await realm();
    const host = unwrap(await hw.netcode.hostRoom({ signalingUrl, gameId, version, validate, maxPlayers: 2 }), 'hostRoom');
    cleanups.push(() => host.close());

    const v = await gw.netcode.joinRoom({ signalingUrl, gameId, version: '2', validate, code: host.code });
    assert(!v.ok && v.error.code === 'version', `wrong version gives ${v.ok ? 'ok' : v.error.code}`);

    const g = unwrap(await gw.netcode.joinRoom({ signalingUrl, gameId, version, validate, code: host.code }), 'join');
    cleanups.push(() => g.close());
    const g3w = await realm();
    const full = await g3w.netcode.joinRoom({ signalingUrl, gameId, version, validate, code: host.code });
    assert(!full.ok && full.error.code === 'full', `full room gives ${full.ok ? 'ok' : full.error.code}`);

    const none = await gw.netcode.joinRoom({ signalingUrl, gameId, version, validate, code: 'ZZZZZZ' });
    assert(!none.ok && none.error.code === 'closed', `unknown room gives ${none.ok ? 'ok' : none.error.code}`);

    const badCode = await gw.netcode.joinRoom({ signalingUrl, gameId, version, validate, code: 'abc' });
    assert(!badCode.ok && badCode.error.code === 'bad-options', 'bad code');
    const noValidate = await gw.netcode.hostRoom({ signalingUrl, gameId, version });
    assert(!noValidate.ok && noValidate.error.code === 'bad-options', 'missing validate');
    const unreachable = await gw.netcode.hostRoom({ signalingUrl: 'http://127.0.0.1:1', gameId, version, validate });
    assert(!unreachable.ok && unreachable.error.code === 'unreachable', `unreachable gives ${unreachable.ok ? 'ok' : unreachable.error.code}`);
  },

  async 'forced TURN relay connects and routes through the relay'() {
    if (!runRelay) throw new Skip('add &relay=1 to run');
    const { host, guest } = await pair({ forceRelay: true }, { forceRelay: true });
    assert(host.turnAvailable, 'server reports TURN available');
    host.on('message', ({ from, msg }) => host.send(from, 'reliable', { echo: msg.n }));
    const echo = waitFor(guest, 'message', ({ msg }) => msg.echo === 1);
    guest.send(host.you, 'reliable', { n: 1 });
    await echo;
    const route = unwrap(await guest.route(host.you), 'route');
    assert(route === 'relay', `route is ${route}`);
    const rtt = await waitFor(guest, 'status', (e) => e.rttMs !== undefined, 4000);
    notes.relayRttMs = rtt.rttMs;
  },
};

for (const [name, fn] of Object.entries(tests)) {
  cleanups = [];
  try {
    await fn();
    results.push({ name, status: 'pass', detail: '' });
    line('pass', `PASS  ${name}`);
  } catch (e) {
    if (e instanceof Skip) {
      results.push({ name, status: 'skip', detail: e.message });
      line('skip', `SKIP  ${name} (${e.message})`);
    } else {
      const detail = e instanceof Error ? e.message : String(e);
      results.push({ name, status: 'fail', detail });
      line('fail', `FAIL  ${name}: ${detail}`);
    }
  }
  for (const c of cleanups.reverse()) c();
  await sleep(200);
}

const failed = results.filter((r) => r.status === 'fail').length;
const passed = results.filter((r) => r.status === 'pass').length;
line(failed ? 'fail' : 'pass', `\n${passed} passed, ${failed} failed, ${results.length - passed - failed} skipped`);
line('', `notes: ${JSON.stringify(notes)}`);
Object.assign(window, { __results: results, __notes: notes, __done: true });
