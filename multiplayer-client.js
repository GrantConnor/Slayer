// Slayer Hub party glue: the Party panel, the game's network messages and remote-player drawing.
// Game-specific by design; the reusable transport lives in netcode/ and must never import from here.
// Reads the game's globals from Slayer.html (x, y, dir, floor, currentBiome, equipmentSlots, ...).
// Slayer.html calls window.slayerParty.frame(k, f) once per frame, just before it draws the local player.
import { hostRoom, joinRoom } from './netcode/index.js';

const SIGNALING_URL = 'https://netcode-signaling.kwuasimoto.workers.dev';
const GAME_ID = 'slayer-hub';
const MAX_PLAYERS = 4;
const SEND_EVERY_MS = 66;        // ~15 Hz while something changes
const KEEPALIVE_MS = 500;        // 2 Hz when standing still
const RENDER_DELAY_MS = 100;     // remote players are drawn this far in the past, between two samples
const APPEARANCE_CHECK_MS = 500;
const SAMPLE_KEEP_MS = 2000;
const FALLBACK_WEAPON = 'Bronze dagger';

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const ui = {
  offline: $('partyOffline'), online: $('partyOnline'), host: /** @type {HTMLButtonElement} */ ($('partyHost')),
  join: /** @type {HTMLButtonElement} */ ($('partyJoin')), codeInput: /** @type {HTMLInputElement} */ ($('partyCodeInput')),
  code: $('partyCode'), copy: $('partyCopy'), members: $('partyMembers'), leave: $('partyLeave'), status: $('partyStatus'),
};

/**
 * @typedef {Record<string, string | null>} Appearance
 * @typedef {{ at: number, s: number, biome: number, x: number, y: number, dir: 1 | -1, k: string, f: number }} Sample
 * @typedef {{ name: string, isHost: boolean, appearance: Appearance, samples: Sample[], lastSeq: number }} Member
 */

/** @type {import('./netcode/index.js').Session | null} */
let session = null;
let busy = false;
/** @type {Map<string, Member>} */
const members = new Map();
let sent = { key: '', at: 0, seq: 0 };
let appearanceCheckedAt = 0;
let appearanceKey = '';
/** @type {Set<string>} */
const reportedSendErrors = new Set();

const version = window.slayerApp?.version;
const SLOT_NAMES = Object.keys(equipmentSlots);
// Only animations the local player can be drawn in (they carry the armour rigs drawPlayerFigure needs).
const PLAYER_ANIMS = new Set(Object.keys(art).filter((k) => k.startsWith('Player ') && torsoLandmarks[k]));

// ---------- validation: every message from the network passes through here first ----------

const isObj = (/** @type {unknown} */ v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isId = (/** @type {unknown} */ v) => typeof v === 'string' && v.length >= 1 && v.length <= 64;
const num = (/** @type {unknown} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const int = (/** @type {unknown} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => Number.isInteger(v) && num(v, lo, hi);
const bad = (/** @type {string} */ message) => ({ ok: /** @type {const} */ (false), error: { code: 'invalid', message } });

/**
 * Unknown items or items in the wrong slot are drawn as empty, so a remote player can never break the drawing code.
 * @param {unknown} v @returns {Appearance | null}
 */
function cleanAppearance(v) {
  if (!isObj(v)) return null;
  const raw = /** @type {Record<string, unknown>} */ (v);
  if (Object.keys(raw).length > SLOT_NAMES.length * 2) return null;
  /** @type {Appearance} */
  const out = {};
  for (const slot of SLOT_NAMES) {
    const name = raw[slot];
    const item = typeof name === 'string' && name.length <= 64 && Object.hasOwn(equipmentCatalog, name) ? equipmentCatalog[name] : null;
    out[slot] = item && item.slot === slot ? /** @type {string} */ (name) : null;
  }
  if (out.weapon === null) out.weapon = FALLBACK_WEAPON;
  return out;
}

/** @param {unknown} v @returns {string} '' when invalid */
const cleanName = (v) => normalizePlayerName(v);

/** @param {unknown} m @returns {m is Record<string, any>} */
function isState(m) {
  if (!isObj(m)) return false;
  const s = /** @type {Record<string, any>} */ (m);
  return int(s.s, 0, Number.MAX_SAFE_INTEGER) && int(s.biome, 0, 99) && num(s.x, 0, WORLD_WIDTH) && num(s.y, 0, 2000)
    && (s.dir === 1 || s.dir === -1) && typeof s.k === 'string' && PLAYER_ANIMS.has(s.k) && int(s.f, 0, art[s.k].length - 1);
}

/** @param {'host' | 'guest'} role @returns {import('./netcode/peer.js').Validate} */
function validatorFor(role) {
  return (channel, m) => {
    if (!isObj(m) || typeof (/** @type {any} */ (m).t) !== 'string') return bad('not a message');
    const msg = /** @type {Record<string, any>} */ (m);
    if (channel === 'fast') {
      if (msg.t !== 'state' || !isState(msg)) return bad('bad state');
      if (role === 'guest' && !isId(msg.id)) return bad('state without id');
      const { t, s, biome, x, y, dir, k, f } = msg;
      return { ok: true, data: role === 'guest' ? { t, id: msg.id, s, biome, x, y, dir, k, f } : { t, s, biome, x, y, dir, k, f } };
    }
    if (role === 'host' && msg.t === 'hello') {
      const name = cleanName(msg.name), appearance = cleanAppearance(msg.appearance);
      return name && appearance ? { ok: true, data: { t: 'hello', name, appearance } } : bad('bad hello');
    }
    if (role === 'host' && msg.t === 'appearance') {
      const appearance = cleanAppearance(msg.appearance);
      return appearance ? { ok: true, data: { t: 'appearance', appearance } } : bad('bad appearance');
    }
    if (role === 'guest' && msg.t === 'roster') {
      if (!Array.isArray(msg.members) || msg.members.length < 1 || msg.members.length > MAX_PLAYERS) return bad('bad roster');
      const list = [];
      for (const r of msg.members) {
        if (!isObj(r) || !isId(r.id) || typeof r.isHost !== 'boolean') return bad('bad roster entry');
        const name = cleanName(r.name), appearance = cleanAppearance(r.appearance);
        if (!name || !appearance) return bad('bad roster entry');
        list.push({ id: r.id, name, isHost: r.isHost, appearance });
      }
      return { ok: true, data: { t: 'roster', members: list } };
    }
    return bad('unknown message ' + String(msg.t).slice(0, 20));
  };
}

// ---------- session lifecycle ----------

function localName() {
  const name = cleanName(playerName);
  if (!name) setStatus('Set your player name first.');
  return name;
}

function localAppearance() {
  /** @type {Appearance} */
  const out = {};
  for (const slot of SLOT_NAMES) out[slot] = equipmentSlots[slot] ?? null;
  return out;
}

async function hostParty() {
  const name = localName();
  if (!name || busy || session) return;
  setBusy(true, 'Creating party…');
  const r = await hostRoom({ signalingUrl: SIGNALING_URL, gameId: GAME_ID, version, maxPlayers: MAX_PLAYERS, validate: validatorFor('host') });
  setBusy(false, '');
  if (!r.ok) return setStatus(describeError(r.error));
  start(r.data, name);
  setStatus('Party open. Share the code.');
}

async function joinParty() {
  const name = localName();
  if (!name || busy || session) return;
  const code = ui.codeInput.value.replace(/\s+/g, '').toUpperCase().replace(/^SLAY-/, '');
  setBusy(true, 'Joining…');
  const r = await joinRoom({ signalingUrl: SIGNALING_URL, gameId: GAME_ID, version, code, validate: validatorFor('guest') });
  setBusy(false, '');
  if (!r.ok) return setStatus(describeError(r.error));
  start(r.data, name);
  const hello = r.data.send(r.data.hostId, 'reliable', { t: 'hello', name, appearance: localAppearance() });
  if (!hello.ok) return failSession('Could not greet the host: ' + hello.error.message);
  setStatus('Joined.');
}

/** @param {import('./netcode/index.js').Session} s @param {string} name */
function start(s, name) {
  session = s;
  members.clear();
  members.set(s.you, { name, isHost: s.isHost, appearance: localAppearance(), samples: [], lastSeq: -1 });
  sent = { key: '', at: 0, seq: 0 };
  appearanceKey = JSON.stringify(localAppearance());
  reportedSendErrors.clear();
  s.on('message', ({ from, msg }) => (s.isHost ? onHostMessage(from, /** @type {any} */ (msg)) : onGuestMessage(/** @type {any} */ (msg))));
  s.on('peer-joined', ({ peerId }) => {
    // A guest's hello can arrive before its channels count as joined; send the roster it missed.
    if (members.has(peerId)) sendTo(peerId, 'reliable', rosterMessage());
  });
  s.on('peer-left', ({ peerId, reason }) => {
    const m = members.get(peerId);
    members.delete(peerId);
    broadcast('reliable', rosterMessage());
    render();
    if (m) setStatus(m.name + (reason === 'left' ? ' left the party.' : ' lost connection.'));
  });
  s.on('closed', ({ reason }) => {
    session = null;
    members.clear();
    render();
    setStatus(closedMessage(reason));
  });
  render();
}

function leaveParty() {
  session?.close();
}

/** @param {string} message */
function failSession(message) {
  session?.close();
  setStatus(message);
}

// ---------- messages ----------

function rosterMessage() {
  return { t: 'roster', members: [...members].map(([id, m]) => ({ id, name: m.name, isHost: m.isHost, appearance: m.appearance })) };
}

/** @param {string} from @param {any} msg */
function onHostMessage(from, msg) {
  if (msg.t === 'hello') {
    const old = members.get(from);
    members.set(from, { name: msg.name, isHost: false, appearance: msg.appearance, samples: old?.samples ?? [], lastSeq: old?.lastSeq ?? -1 });
    broadcast('reliable', rosterMessage());
    render();
    if (!old) setStatus(msg.name + ' joined.');
  } else if (msg.t === 'appearance') {
    const m = members.get(from);
    if (!m) return;
    m.appearance = msg.appearance;
    broadcast('reliable', rosterMessage());
  } else if (msg.t === 'state') {
    if (!members.has(from)) return; // no hello yet
    addSample(from, msg);
    const relay = { ...msg, id: from };
    for (const peerId of /** @type {import('./netcode/index.js').Session} */ (session).peers()) if (peerId !== from) sendTo(peerId, 'fast', relay);
  }
}

/** @param {any} msg */
function onGuestMessage(msg) {
  const s = /** @type {import('./netcode/index.js').Session} */ (session);
  if (msg.t === 'roster') {
    if (!msg.members.some((/** @type {any} */ m) => m.id === s.you)) return; // the host hasn't processed our hello yet
    const previous = new Map(members);
    members.clear();
    for (const m of msg.members) {
      const old = previous.get(m.id);
      members.set(m.id, { name: m.name, isHost: m.isHost, appearance: m.id === s.you ? localAppearance() : m.appearance, samples: old?.samples ?? [], lastSeq: old?.lastSeq ?? -1 });
    }
    render();
  } else if (msg.t === 'state') {
    if (msg.id !== s.you && members.has(msg.id)) addSample(msg.id, msg);
  }
}

/** @param {string} peerId @param {'reliable' | 'fast'} channel @param {object} msg */
function sendTo(peerId, channel, msg) {
  if (!session) return;
  const r = session.send(peerId, channel, msg);
  if (!r.ok) reportSendError(r.error);
}

/** @param {'reliable' | 'fast'} channel @param {object} msg */
function broadcast(channel, msg) {
  if (!session?.isHost) return;
  const r = session.broadcast(channel, msg);
  if (!r.ok) reportSendError(r.error);
}

/** @param {{ code: string, message: string }} e */
function reportSendError(e) {
  if (e.code === 'unknown-peer' || e.code === 'session-closed') return; // a peer left between the check and the send
  if (reportedSendErrors.has(e.code)) return;
  reportedSendErrors.add(e.code);
  setStatus('Network send failed: ' + e.message);
  console.error('[party] send failed', e);
}

// ---------- per-frame: send our state, draw everyone else ----------

/** @param {string} id @param {any} msg */
function addSample(id, msg) {
  const m = members.get(id);
  if (!m || msg.s <= m.lastSeq) return; // 'fast' is unordered: drop anything older than what we have
  m.lastSeq = msg.s;
  const now = performance.now();
  m.samples.push({ at: now, s: msg.s, biome: msg.biome, x: msg.x, y: msg.y, dir: msg.dir, k: msg.k, f: msg.f });
  while (m.samples.length > 2 && now - m.samples[0].at > SAMPLE_KEEP_MS) m.samples.shift();
}

/** @param {string} k @param {number} f @param {number} now */
function sendState(k, f, now) {
  const s = /** @type {import('./netcode/index.js').Session} */ (session);
  const state = { t: 'state', s: 0, biome: currentBiome, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, dir: dir < 0 ? -1 : 1, k, f };
  const key = `${state.biome}|${state.x}|${state.y}|${state.dir}|${k}|${f}`;
  const due = now - sent.at >= KEEPALIVE_MS || (key !== sent.key && now - sent.at >= SEND_EVERY_MS);
  if (!due || !PLAYER_ANIMS.has(k)) return;
  state.s = ++sent.seq;
  sent.key = key;
  sent.at = now;
  if (s.isHost) broadcast('fast', { ...state, id: s.you });
  else sendTo(s.hostId, 'fast', state);
}

/** @param {number} now */
function syncAppearance(now) {
  if (now - appearanceCheckedAt < APPEARANCE_CHECK_MS) return;
  appearanceCheckedAt = now;
  const s = /** @type {import('./netcode/index.js').Session} */ (session);
  const appearance = localAppearance(), key = JSON.stringify(appearance);
  if (key === appearanceKey) return;
  appearanceKey = key;
  const me = members.get(s.you);
  if (me) me.appearance = appearance;
  if (s.isHost) broadcast('reliable', rosterMessage());
  else sendTo(s.hostId, 'reliable', { t: 'appearance', appearance });
}

/** @param {number} now */
function drawRemotes(now) {
  const s = /** @type {import('./netcode/index.js').Session} */ (session);
  const renderAt = now - RENDER_DELAY_MS;
  for (const [id, m] of members) {
    if (id === s.you || !m.samples.length) continue;
    const list = m.samples;
    let i = list.length - 1;
    while (i > 0 && list[i].at > renderAt) i--;
    const a = list[i], b = list[i + 1];
    if (a.biome !== currentBiome) continue;
    let px = a.x, py = a.y;
    if (b && b.biome === a.biome && b.at > a.at && renderAt > a.at) {
      const t = Math.min(1, (renderAt - a.at) / (b.at - a.at));
      px = a.x + (b.x - a.x) * t;
      py = a.y + (b.y - a.y) * t;
    }
    drawPlayerFigure(a.k, a.f, px, floor - py, a.dir, m.appearance);
    drawPlayerNametag(a.k, a.f, px, floor - py, a.dir, m.name, null);
  }
}

window.slayerParty = {
  /** @param {string} k current local animation @param {number} f its frame */
  frame(k, f) {
    if (!session) return;
    const now = performance.now();
    sendState(k, f, now);
    syncAppearance(now);
    drawRemotes(now);
  },
};

// ---------- UI ----------

/** @param {string} text */
function setStatus(text) {
  ui.status.textContent = text;
}

/** @param {boolean} on @param {string} text */
function setBusy(on, text) {
  busy = on;
  if (text) setStatus(text);
  render();
}

function render() {
  ui.offline.hidden = !!session;
  ui.online.hidden = !session;
  ui.host.disabled = ui.join.disabled = ui.codeInput.disabled = busy || !version;
  if (!session) return;
  ui.code.textContent = session.code;
  ui.members.replaceChildren();
  let first = true;
  for (const [id, m] of members) {
    if (!first) ui.members.append(', ');
    first = false;
    const span = document.createElement('span');
    span.textContent = (m.isHost ? '♛ ' : '') + m.name + (id === session.you ? ' (you)' : '');
    ui.members.append(span);
  }
}

/** @param {{ code: string, message: string }} e */
function describeError(e) {
  switch (e.code) {
    case 'version': {
      const v = /room runs version (\S+), you have (\S+)/.exec(e.message);
      return v ? `Your game is Alpha ${v[2]}, the host is Alpha ${v[1]}. Update and rejoin.` : 'Your game version differs from the host. Update and rejoin.';
    }
    case 'full': return `That party is full (${MAX_PLAYERS} players).`;
    case 'closed': return 'No open party with that code.';
    case 'game': return 'That code is not a Slayer Hub party.';
    case 'rate': case 'rejected': return 'The party server refused: ' + e.message;
    case 'unreachable': return "Can't reach the party server. Check your internet connection.";
    case 'connect-timeout': case 'negotiation-failed': case 'timeout': case 'disconnected':
      return "Couldn't connect to the host (" + e.code + ').';
    default: return e.message;
  }
}

/** @param {string} reason */
function closedMessage(reason) {
  switch (reason) {
    case 'closed': return 'You left the party.';
    case 'host-closed': case 'host-left': return 'The host left — party ended.';
    case 'timeout': case 'disconnected': return 'Lost connection to the host.';
    case 'signaling-lost': return 'Lost connection to the party server.';
    case 'misbehaving': return 'Connection error: the host sent invalid data.';
    default: return 'Party ended (' + reason + ').';
  }
}

ui.host.onclick = () => void hostParty();
ui.join.onclick = () => void joinParty();
ui.leave.onclick = leaveParty;
ui.copy.onclick = () => {
  if (!session) return;
  navigator.clipboard.writeText(session.code).then(() => setStatus('Code copied.'), (e) => setStatus('Copy failed: ' + e.message));
};
// Room codes contain letters the game uses as hotkeys; keep typing in the box away from them.
for (const type of ['keydown', 'keyup']) ui.codeInput.addEventListener(type, (e) => {
  e.stopPropagation();
  if (type === 'keydown' && /** @type {KeyboardEvent} */ (e).key === 'Enter') void joinParty();
});
// Closing the game ends the room straight away instead of after the 15 s host grace.
addEventListener('pagehide', () => session?.close());

if (!version) setStatus('Party play needs the game launcher.');
render();
