// Slayer Hub party glue: the Party panel, the game's network messages and remote-player drawing.
// Game-specific by design; the reusable transport lives in netcode/ and must never import from here.
// Reads the game's globals from Slayer.html (x, y, dir, floor, currentBiome, equipmentSlots, ...).
// Slayer.html calls window.slayerParty.frame(k, f) once per frame, just before it draws the local player.
import { hostRoom, joinRoom } from './netcode/index.js';
import { createTrading } from './trading.js';

// A development build can point at another server (SLAYER_SIGNALING_URL, see main.js); players always get the deployed one.
const SIGNALING_URL = window.slayerApp?.signalingUrl || 'https://netcode-signaling.kwuasimoto.workers.dev';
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
const trading=createTrading({getSession:()=>session,members,sendTo});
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
    && num(s.health,0,10000000)&&num(s.maximum,1,10000000)&&s.health<=s.maximum&&num(s.defence,0,1000000)&&num(s.shield,0,Math.floor(s.maximum*.15))&&(s.shield===0||s.health===s.maximum)&&typeof s.title==='string'&&s.title.length<=100&&['top','left','right','below'].includes(s.titlePosition)&&typeof s.pet==='string'&&(s.pet===''||Object.hasOwn(monsterFrames,s.pet)&&(Object.hasOwn(bossMeta,s.pet)||s.pet==='Golden Imp'))&&num(s.petX,0,WORLD_WIDTH)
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
      const { t, s, biome, x, y, dir, k, f, health, maximum,shield,defence,title,titlePosition,pet,petX } = msg;
      return { ok: true, data: role === 'guest' ? { t, id: msg.id, s, biome, x, y, dir, k, f,health,maximum,shield,defence,title,titlePosition,pet,petX } : { t, s, biome, x, y, dir, k, f,health,maximum,shield,defence,title,titlePosition,pet,petX } };
    }
    if(msg.t==='trade')return trading.validate(msg,role)?{ok:true,data:msg}:bad('bad trade');
    if(msg.t==='damage-splat')return int(msg.biome,0,99)&&num(msg.x,0,WORLD_WIDTH)&&num(msg.y,-2000,2000)&&int(msg.amount,1,10000000)&&['red','purple','normal','bloodShield'].includes(msg.tint)&&(role==='host'||isId(msg.from))?{ok:true,data:msg}:bad('bad damage splat');
    if(msg.t==='heal-splat')return int(msg.biome,0,99)&&num(msg.x,0,WORLD_WIDTH)&&num(msg.y,-2000,2000)&&int(msg.amount,1,10000000)&&(role==='host'||isId(msg.from))?{ok:true,data:msg}:bad('bad healing splat');
    if(msg.t==='arena-impact'||msg.t==='arena-special-end')return validArena(msg.key)&&isId(msg.epoch)&&isId(msg.id)&&validEnemy(msg.enemy)&&(msg.t!=='arena-impact'||typeof msg.smashing==='boolean'&&typeof msg.guthanSpecial==='boolean')?{ok:true,data:msg}:bad('bad impact');
    if (msg.t==='arena-death'&&role==='host') return validArena(msg.key)&&isId(msg.epoch)?{ok:true,data:{t:msg.t,key:msg.key,epoch:msg.epoch}}:bad('bad death');
    if (msg.t==='arena-lock'&&role==='guest') return validArena(msg.key)&&typeof msg.locked==='boolean'?{ok:true,data:{t:msg.t,key:msg.key,locked:msg.locked}}:bad('bad lock');
    if (msg.t==='arena-transfer'&&role==='guest') return validArena(msg.key)&&isId(msg.epoch)&&isId(msg.owner)&&Array.isArray(msg.enemies)&&msg.enemies.length<=24&&msg.enemies.every(validEnemy)&&Array.isArray(msg.credit)&&msg.credit.length<=24&&msg.credit.every(c=>isNpcId(c.id)&&Array.isArray(c.ids)&&c.ids.length<=MAX_PLAYERS&&c.ids.every(isId))?{ok:true,data:msg}:bad('bad transfer');
    if (msg.t==='arena-splats') return validArena(msg.key)&&isId(msg.epoch)&&Array.isArray(msg.hits)&&msg.hits.length<=24&&msg.hits.every(validSplat)?{ok:true,data:msg}:bad('bad splats');
    if (msg.t === 'arena-destination' && role==='guest') return validArena(msg.key)?{ok:true,data:{t:msg.t,key:msg.key,raidJoin:msg.raidJoin===true,raidPrepare:msg.raidPrepare===true}}:bad('bad destination');
    if (msg.t === 'arena-enter' && role==='host') return validArena(msg.key)?{ok:true,data:{t:msg.t,key:msg.key}}:bad('bad arena');
    if (msg.t === 'arena-owner' && role==='guest') return validArena(msg.key)&&isId(msg.owner)&&isId(msg.epoch)?{ok:true,data:msg}:bad('bad owner');
    if (msg.t === 'arena-world') return validArena(msg.key)&&isId(msg.epoch)&&int(msg.seq,1,Number.MAX_SAFE_INTEGER)&&Array.isArray(msg.enemies)&&msg.enemies.length<=24&&msg.enemies.every(validEnemy)&&(!raidKey(msg.key)||(int(msg.raidWave,1,3)&&typeof msg.raidCleared==='boolean'&&typeof msg.raidReady==='boolean'&&num(msg.raidDelay,0,5)&&typeof msg.raidFirst==='boolean'&&typeof msg.raidStarted==='boolean'&&Array.isArray(msg.raidPresent)&&msg.raidPresent.length<=MAX_PLAYERS&&msg.raidPresent.every(isId)))?{ok:true,data:msg}:bad('bad world');
    if (msg.t === 'arena-hit') return validArena(msg.key)&&isId(msg.epoch)&&isNpcId(msg.enemy)&&int(msg.damage,1,1000000)&&num(msg.defence,0,1000000)&&validHitDebuffs(msg.debuffs)&&(role==='host'||isId(msg.from))?{ok:true,data:msg}:bad('bad hit');
    if(msg.t==='arena-unique')return validArena(msg.key)&&isId(msg.epoch)&&isId(msg.id)&&isNpcId(msg.enemy)&&typeof msg.boss==='string'&&!!bossMeta[msg.boss]&&typeof msg.item==='string'&&msg.item.length<=100&&isUniqueLoot(msg.item,msg.boss)&&(Object.hasOwn(equipmentCatalog,msg.item)||Object.hasOwn(slayerGear,msg.item))&&int(msg.count,1,100)&&(role==='host'||isId(msg.from))?{ok:true,data:msg}:bad('bad unique drop');
    if (msg.t === 'arena-kill') return validArena(msg.key)&&isId(msg.epoch)&&validEnemy(msg.enemy)&&Array.isArray(msg.eligible)&&msg.eligible.length<=MAX_PLAYERS&&msg.eligible.every(isId)?{ok:true,data:msg}:bad('bad kill');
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
  resetArena();
  if(!s.isHost&&currentBiome!==0)returnGuestToHub();
  if(!s.isHost&&!portalWindow.hidden)closePortal();
  members.clear();
  members.set(s.you, { name, isHost: s.isHost, appearance: localAppearance(), samples: [], lastSeq: -1 });
  sent = { key: '', at: 0, seq: 0 };
  appearanceKey = JSON.stringify(localAppearance());
  reportedSendErrors.clear();
  s.on('message', ({ from, msg }) => (s.isHost ? onHostMessage(from, /** @type {any} */ (msg)) : onGuestMessage(/** @type {any} */ (msg))));
  s.on('peer-joined', ({ peerId }) => {
    // A guest's hello can arrive before its channels count as joined; send the roster it missed.
    if (members.has(peerId)) {sendTo(peerId, 'reliable', rosterMessage());if(s.isHost)sendTo(peerId,'reliable',{t:'arena-destination',key:hostDestination,raidPrepare:raidPreparing&&raidPartyIds.has(peerId)});}
  });
  s.on('peer-left', ({ peerId, reason }) => {
    const m = members.get(peerId);
    trading.peerLeft(peerId);
    members.delete(peerId);
    if (s.isHost) {if(raidKey(hostDestination)&&raidPartyIds.has(peerId))abortRaidParty('A party member disconnected — raid reset.');else{setPeerArena(peerId,'');closeEmptyArena();}}
    broadcast('reliable', rosterMessage());
    render();
    if (m) setStatus(m.name + (reason === 'left' ? ' left the party.' : ' lost connection.'));
  });
  s.on('closed', ({ reason }) => {
    trading.reset();
    session = null;
    resetArena();
    if(isRaidArea())raidLeave('Party disconnected — raid reset.');else if(currentArena())originalSpawn();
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
  if(msg.t==='trade'){trading.host(from,msg);return;}
  if(msg.t==='damage-splat'){if(!members.has(from))return;const relay={...msg,from};showRemoteDamage(relay);for(const id of session.peers())if(id!==from)sendTo(id,'reliable',relay);return;}
  if(msg.t==='heal-splat'){const sample=members.get(from)?.samples.at(-1);if(!sample||sample.biome!==msg.biome)return;const relay={...msg,from};showRemoteHeal(relay);for(const id of session.peers())if(id!==from)sendTo(id,'reliable',relay);return;}
  if(msg.t.startsWith('arena-')){if(members.has(from))hostArena(from,msg);return;}
  if (msg.t === 'hello') {
    const old = members.get(from);
    members.set(from, { name: msg.name, isHost: false, appearance: msg.appearance, samples: old?.samples ?? [], lastSeq: old?.lastSeq ?? -1 });
    if(raidPreparing)raidPartyIds.add(from);
    broadcast('reliable', rosterMessage());
    sendTo(from,'reliable',{t:'arena-destination',key:hostDestination,raidPrepare:raidPreparing&&raidPartyIds.has(from)});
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
  if(msg.t==='trade'){trading.receive(msg);return;}
  const s = /** @type {import('./netcode/index.js').Session} */ (session);
  if(msg.t==='damage-splat'){showRemoteDamage(msg);return;}
  if(msg.t==='heal-splat'){showRemoteHeal(msg);return;}
  if(msg.t.startsWith('arena-')){receiveArena(msg);return;}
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
  m.samples.push({ at: now, s: msg.s, biome: msg.biome, x: msg.x, y: msg.y, dir: msg.dir, k: msg.k, f: msg.f,health:msg.health,maximum:msg.maximum,shield:msg.shield,defence:msg.defence,title:msg.title,titlePosition:msg.titlePosition,pet:msg.pet,petX:msg.petX });
  while (m.samples.length > 2 && now - m.samples[0].at > SAMPLE_KEEP_MS) m.samples.shift();
}

/** @param {string} k @param {number} f @param {number} now */
function sendState(k, f, now) {
  const s = /** @type {import('./netcode/index.js').Session} */ (session);
  const state = { t: 'state', s: 0, biome: currentBiome, x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, dir: dir < 0 ? -1 : 1, k, f,health:Math.max(0,Math.min(hp,maxHP())),maximum:maxHP(),shield:activeBloodShield(),defence:totals(nearestEnemy())[1],title:achState?.title||'',titlePosition:titlePosition(achState?.titlePosition),pet:activePet&&ownedPets.includes(activePet)?activePet:'',petX:Math.max(0,Math.min(WORLD_WIDTH,petX??x)) };
  const key = `${state.biome}|${state.x}|${state.y}|${state.dir}|${k}|${f}|${state.health}|${state.maximum}|${state.shield}|${state.defence}|${state.title}|${state.titlePosition}|${state.pet}|${state.petX}`;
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
    const latest=list.at(-1);drawRemotePet(a,b,renderAt);
    drawPlayerFigure(a.k, a.f, px, floor - py, a.dir, m.appearance);
    drawPlayerNametag(a.k,a.f,px,floor-py,a.dir,m.name,latest.title,latest.health,latest.maximum,latest.titlePosition,latest.shield||0);
  }
}

function drawRemotePet(a,b,renderAt){
  if(!a.pet)return;const rows=useRows(monsterFrames[a.pet]);if(!rows)return;
  let px=a.petX;const moving=!!b&&b.pet===a.pet&&Math.abs(b.petX-a.petX)>1,face=moving?Math.sign(b.petX-a.petX):a.dir;
  if(moving&&b.at>a.at)px+=(b.petX-a.petX)*Math.max(0,Math.min(1,(renderAt-a.at)/(b.at-a.at)));
  const row=rows[moving?1:0]||rows[0],frameIndex=Math.floor(clock*(moving?9:4))%row.length,im=row[frameIndex];if(!im?.naturalWidth)return;
  const height=(monsterConfig[a.pet]?.[7]||150)*.25,width=height*im.naturalWidth/im.naturalHeight;
  g.save();g.translate(px,floor);g.scale(face*(bossMeta[a.pet]?.flip?-1:1),1);const repaired=a.pet==="Wildy Wyrm"&&!moving?repairedMonsterSprite(a.pet,0,row,frameIndex,im):null;if(repaired){const rw=width*repaired.width/repaired.originalWidth,rh=height*repaired.height/repaired.originalHeight;g.drawImage(repaired.image,-rw/2,-rh,rw,rh);}else g.drawImage(im,-width/2,-height,width,height);g.restore();
}
function showRemoteDamage(msg){if(msg.from!==session?.you&&members.has(msg.from)&&msg.biome===currentBiome)splats.push({x:msg.x,y:msg.y,t:clock,text:msg.amount,color:'#fff',tint:msg.tint==='normal'?undefined:msg.tint});}
function showRemoteHeal(msg){if(msg.from!==session?.you&&members.has(msg.from)&&msg.biome===currentBiome)splats.push({x:msg.x,y:msg.y,t:clock,text:msg.amount,color:'#FFE7A3',tint:'healingItem'});}
const farmingSeen=new Map(),partyFarming=new Map();
function resetPartyFarming(){farmingSeen.clear();partyFarming.clear();}
function observeFarmingDamage(e){if(!currentBiome||bossMeta[huntTarget]||e.boss||!e.farmingId)return;const seen=farmingSeen.get(e.farmingId)||{};for(const [id,total] of Object.entries(e.mpDamage||{})){if(!Number.isFinite(total)||total<=0)continue;const delta=Math.max(0,total-(seen[id]||0));if(!delta)continue;seen[id]=total;const stats=partyFarming.get(id)||{damage:0,started:clock};stats.damage+=delta;partyFarming.set(id,stats);if(id===session?.you)recordFarmingDamage(delta);}farmingSeen.set(e.farmingId,seen);}
function selectBossTarget(e,inRange){const ranged=isRangedBoss(e),candidates=[];for(const [id,member] of members){const self=id===session.you,s=self?{x,y,health:hp,biome:currentBiome}:member.samples.at(-1);if(!s||s.health<=0||s.biome!==currentBiome||s.x<=safeX||(!self&&performance.now()-s.at>2000)||(inRange&&!ranged&&Math.abs(s.x-e.x)>enemyAttackRange(e,18)))continue;const distance=Math.abs(s.x-e.x),front=(s.x-e.x)*(e.face||1)>=0;candidates.push({id,x:s.x,y:s.y,score:e.mpThreat?.[id]||0,distance,front});}candidates.sort((a,b)=>ranged?(Number(b.front)-Number(a.front)||a.distance-b.distance||a.id.localeCompare(b.id)):(b.score-a.score||a.distance-b.distance||a.id.localeCompare(b.id)));return candidates[0]||null;}
// Damage this window credited, as the encounter's owner, per player in the current arena (read by scripts/party.mjs).
const arenaCredit=new Map();
function creditBossDamage(e,id,amount,reportedDefence){if(amount<=0)return;arenaCredit.set(id,(arenaCredit.get(id)||0)+amount);if(!e.boss&&bossMeta[huntTarget])return;const ledger=e.mpDamage??={};ledger[id]=(ledger[id]||0)+amount;const threat=e.mpThreat??={};const appearance=members.get(id)?.appearance;const eq=id===session.you?equipmentSlots:appearance?.equipment||appearance?.eq||appearance||{};if(!isRangedBoss(e)&&(e.boss||e.raidBoss))threat[id]=(threat[id]||0)+amount*threatMultiplier(eq,id===session.you?totals(e)[1]:reportedDefence??members.get(id)?.samples.at(-1)?.defence??10);e.fightStarted??=clock;if(!e.boss){e.farmingId??=crypto.randomUUID();observeFarmingDamage(e);}}
function logFightDamage(e){if(!e.boss||!claimOnce('fight-log|'+e.mpId))return;const ledger=e.mpDamage||{};const ids=new Set([...Object.keys(ledger),session.you,...[...members].filter(([id,m])=>id!==session.you&&m.samples.at(-1)?.biome===currentBiome).map(([id])=>id)]);for(const id of ids){const name=members.get(id)?.name;if(id===session.you)sessionLog('You did '+(ledger[id]||0).toLocaleString()+' damage this fight');else if(name)sessionLog(name+' did '+(ledger[id]||0).toLocaleString()+' damage this fight');}}
function drawPartyHUD(){
  if(!session||!members.size)return;
  const boss=currentBiome&&ready&&arenaKey===currentArena()?enemies.find(e=>e.boss&&e.hp>0):null;
  const elapsed=boss?Math.max(1,clock-(boss.fightStarted??clock)):1;
  const rows=[...members.entries()].sort(([a,am],[b,bm])=>a===session.you?-1:b===session.you?1:Number(bm.isHost)-Number(am.isHost));
  const left=18,top=63,w=248,rowH=32,headerH=25,bh=14,barW=157;
  g.save();g.filter='none';g.globalAlpha=1;g.shadowBlur=0;g.textBaseline='middle';
  g.fillStyle='#242019e8';g.fillRect(left,top,w,headerH+rows.length*rowH+5);g.strokeStyle='#a58b5b';g.lineWidth=1;g.strokeRect(left+.5,top+.5,w-1,headerH+rows.length*rowH+4);
  g.font='bold 13px Segoe UI, sans-serif';g.fillStyle='#e8d8b5';g.textAlign='left';g.fillText('PARTY',left+8,top+12);
  g.textAlign='right';g.fillText('DPS',left+w-9,top+12);
  rows.forEach(([id,m],i)=>{
    const self=id===session.you,sample=self?null:m.samples.at(-1),known=self||!!sample;
    const maximum=self?maxHP():sample?.maximum,health=self?hp:sample?.health;
    const ratio=known?Math.max(0,Math.min(1,health/Math.max(1,maximum))):0;
    const rowY=top+headerH+i*rowH,barY=rowY+15;
    const damage=boss?.mpDamage?.[id]||0,stats=partyFarming.get(id),regular=currentBiome&&huntTarget&&!bossMeta[huntTarget],dps=boss?Math.round(damage/elapsed):regular?(self?Math.round(farmingDamage/farmingElapsed()):Math.round((stats?.damage||0)/Math.max(1,clock-(stats?.started??clock)))):0;
    g.textAlign='left';g.font='bold 12px Segoe UI, sans-serif';g.fillStyle=self?'#f3d184':'#f5ead4';
    const label=m.name+(self?' (you)':'')+(known&&health<=0?' [KO]':'');g.fillText(label,left+8,rowY+7,barW);
    g.fillStyle='#4b2725';g.fillRect(left+8,barY,barW,bh);
    if(known){g.fillStyle=ratio<=.25?'#bd493c':ratio<=.5?'#c39b42':'#48ad58';g.fillRect(left+9,barY+1,(barW-2)*ratio,bh-2);}
    g.strokeStyle='#796849';g.strokeRect(left+8.5,barY+.5,barW-1,bh-1);
    g.font='bold 10px Segoe UI, sans-serif';g.textAlign='center';g.fillStyle='#fff';g.fillText(known?Math.round(health).toLocaleString()+' / '+Math.round(maximum).toLocaleString():'Connecting…',left+8+barW/2,barY+bh/2);
    g.font='bold 13px Segoe UI, sans-serif';g.textAlign='right';g.fillStyle='#e6ca8a';g.fillText(dps.toLocaleString(),left+w-9,barY+bh/2);
  });g.restore();
}
window.slayerParty = {
  cancelTrade(){trading.cancel();},
  drawPartyHUD,
  inParty(){return !!session;},
  // Names of party members whose position updates have reached this window (used by scripts/party.mjs).
  arenaCredit(){return Object.fromEntries([...arenaCredit].map(([id,d])=>[members.get(id)?.name??id,d]));},
  remoteSeen(){return [...members].filter(([id,m])=>id!==session?.you&&m.samples.length>0).map(([,m])=>m.name);},
  raidPresence(){if(!session)return 'Players present: 1/1';const ids=session.isHost?[...raidPartyIds].filter(id=>arenaMembers.get(id)===currentArena()):raidState?.presentIds||[];return 'Players present: '+ids.length+'/'+(session.isHost?raidPartyIds.size:members.size);},
  raidOwner(){return !session||owns();},
  raidReady(){return !session||raidPartyReady();},
  raidTransition(){if(session?.isHost)arenaFrame(performance.now());},
  raidAbort(){if(session&&isRaidArea())requestRaidAbort();},
  raidFinish(){if(session?.isHost)abortRaidParty('Playtest complete — no rewards yet.');},
  shareShieldAbsorb(amount){if(!session||!currentBiome||amount<=0)return;const msg={t:'damage-splat',biome:currentBiome,x:Math.max(0,Math.min(WORLD_WIDTH,x-22)),y:floor-155-y,amount:Math.round(amount),tint:'bloodShield'};if(session.isHost)broadcast('reliable',{...msg,from:session.you});else sendTo(session.hostId,'reliable',msg);},
  shareDamage(amount,source){if(!session||amount<=0||!currentBiome)return;const msg={t:'damage-splat',biome:currentBiome,x:Math.max(0,Math.min(WORLD_WIDTH,x+(lastShieldAbsorbed?22:0))),y:floor-155-y,amount:Math.round(amount),tint:/smoke|zamorak/i.test(source)?'purple':/bleed/i.test(source)?'red':'normal'};if(msg.amount<1)return;if(session.isHost)broadcast('reliable',{...msg,from:session.you});else sendTo(session.hostId,'reliable',msg);},
  shareHeal(amount){if(!session||amount<=0)return;const msg={t:'heal-splat',biome:currentBiome,x,y:floor-155-y,amount:Math.round(amount)};if(session.isHost)broadcast('reliable',{...msg,from:session.you});else sendTo(session.hostId,'reliable',msg);},
  isSharedFight(){return !!session&&!!currentArena();},
  trackBossDamage(e,amount){if(!session||!currentArena())return false;if(owns()&&!predicting){identify(e);creditBossDamage(e,session.you,amount);}return true;},
  bossDamage(e){return session&&currentArena()?e.mpDamage?.[session.you]||0:undefined;},
  resetFarmingDamage:resetPartyFarming,
  bossCombatTarget(e){if(!owns()||!(e.boss||e.raidBoss))return null;return selectBossTarget(e,false);},
  enemyImpact(e,smashing,guthanSpecial){if(!owns())return true;identify(e);const ordinary=(e.boss||e.raidBoss)&&!smashing&&!guthanSpecial&&(!isRangedBoss(e)?e.anim!==5:true),ranged=isRangedBoss(e);const target=ordinary&&!ranged?selectBossTarget(e,true):null;e.mpTarget=target?.id||null;if(ordinary&&!ranged&&!target)return false;sendArena({t:'arena-impact',key:arenaKey,epoch,id:crypto.randomUUID(),enemy:rebase(copy(e),-clock),smashing,guthanSpecial});return hp>0&&x>safeX&&(!e.mpTarget||e.mpTarget===session.you);},
  reflectDamage(e,amount){if(!session||!currentArena())return false;const local=enemies.find(v=>v.mpId===e.mpId);if(!local||local.hp<=0)return true;if(owns()){const d=Math.min(local.hp,amount);participate(local,session.you);creditBossDamage(local,session.you,d);local.hp-=d;showElysianReflection(local,d);if(!local.hp)finishEnemyKill(local);}else sendArena({t:'arena-hit',key:arenaKey,epoch,enemy:local.mpId,damage:Math.min(1000000,amount),defence:totals(local)[1],reflection:true});return true;},
  specialEnd(e){if(owns()&&e.nexSpecial&&clock>=e.nexSpecial.ends){identify(e);sendArena({t:'arena-special-end',key:arenaKey,epoch,id:crypto.randomUUID(),enemy:rebase(copy(e),-clock)});}},
  sharedIce(){return !!session&&!!currentArena();},
  announceUnique(e,item,count){if(!session||!ready||!currentArena()||deathLocked||!e.boss||!isNpcId(e.mpId))return;sendArena({t:'arena-unique',key:arenaKey,epoch,id:crypto.randomUUID(),enemy:e.mpId,boss:e.name,item,count});},
  personalIceActive(e){return session&&currentArena()?personalIceCount(e)<5:undefined;},
  personalIceClicks(e){return session&&currentArena()?personalIceCount(e):undefined;},
  claimCharge(e){return !session||!currentArena()||claimOnce(e.mpId+'|charge|'+e.nexSpecial?.mpAttack);},
  diagnostics(){return {role:!session?'offline':session.isHost?'host':'guest',arena:arenaKey,owner:session?owner===session.you?'local':'remote':null,epoch,ready,predicting,deathLocked,received,seq,hostDestination};},
  /** @param {string} k current local animation @param {number} f its frame */
  frame(k, f) {
    if (!session) return;
    const now = performance.now();
    trading.tick();
    arenaFrame(now);
    sendState(k, f, now);
    syncAppearance(now);
    drawRemotes(now);
  },
};


/* Shared encounter playtest: host routes one simulation owner per biome/hunt.
 * The first entrant simulates the world until leaving; the host assigns successors.
 * Individual player damage rolls and loot stay local. No changes to transport.
 */
const arenaMembers=new Map(), arenaRooms=new Map(), participants=new Map(), rewarded=new Set(), hitTimes=new Map();
let arenaKey='',owner='',epoch='',seq=0,received=0,lastWorld=0,idCounter=0,ready=false,localAttack=false,rewarding=false,predicting=false;
let shadow=[],shadowVersion=-1;
const seenImpacts=new Set(),hazardContacts=new Map(),localPrisons=new Map();
function personalIceKey(e){return epoch+'|'+(e.nexSpecial?.mpAttack||e.mpId);}
function personalIceCount(e){return localPrisons.get(personalIceKey(e))||0;}
function claimOnce(id){if(seenImpacts.has(id))return false;seenImpacts.add(id);if(seenImpacts.size>4096)seenImpacts.delete(seenImpacts.values().next().value);return true;}
let hostDestination='',joiningHostPortal=false,deathLocked=false;
function showElysianReflection(e,amount){if(amount<=0)return;const hit={x:e.x,y:floor-155,delay:0,amount,color:'#fff',tint:'elysianReflection'};splats.push({x:hit.x,y:hit.y,t:clock,text:amount,color:hit.color,tint:hit.tint});sendArena({t:'arena-splats',key:arenaKey,epoch,hits:[hit]});}
const validSplat=h=>isObj(h)&&num(h.x,0,WORLD_WIDTH)&&num(h.y,-1000,2000)&&num(h.delay,0,2)&&num(h.amount,0,1000000)&&['#fff','#ffd05b','#f3ce80'].includes(h.color)&&(!h.tint||['poison','elysianReflection'].includes(h.tint));
const raidKey=k=>typeof k==='string'&&isRaidArea(Number(k.split('|')[0]));
const validArena=k=>typeof k==='string'&&(k===''||(raidKey(k)&&k===Number(k.split('|')[0])+'|'+RAID_AREAS[Number(k.split('|')[0])].target)||(k.length<=100&&/^\d+\|/.test(k)&&
  Object.hasOwn(monsterConfig,k.slice(k.indexOf('|')+1))&&(huntRoster[Number(k.split('|')[0])]||[]).some(r=>r[0]===k.slice(k.indexOf('|')+1)&&r[2])));
const isNpcId=id=>typeof id==='string'&&/^npc:[0-9a-f-]{36}:\d+$/.test(id);
const validEnemy=e=>isObj(e)&&isNpcId(e.mpId)&&typeof e.name==='string'&&Object.hasOwn(monsterConfig,e.name)&&
  num(e.x,0,WORLD_WIDTH)&&num(e.home,0,WORLD_WIDTH)&&num(e.hp,0,10000000)&&num(e.max,1,10000000)&&e.hp<=e.max&&int(e.anim,0,7)&&(e.face===1||e.face===-1)&&num(e.level,0,1000);
function validNexRewardSource(key,e,known){const expected=key.slice(key.indexOf('|')+1);if(!isNex(e)&&expected!=='Nex'&&expected!==NEX_HARD&&!(known&&isNex(known)))return true;return isNex(e)&&e.name===expected&&e.boss===true&&(!known||known.name===e.name);}
const currentArena=()=>currentBiome&&huntTarget&&huntEligible(huntTarget)&&(!isRaidArea()||raidState&&!raidState.failed)?currentBiome+'|'+huntTarget:'';
let raidPartyIds=new Set(),raidPreparing=false;
const raidLobby=document.createElement('section');raidLobby.hidden=true;raidLobby.setAttribute('role','dialog');raidLobby.setAttribute('aria-label','Raid preparation');raidLobby.style.cssText='position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:min(420px,90vw);background:#211d18;color:#e8d8b5;border:2px solid #a58b5b;box-shadow:0 0 0 100vmax #0009;padding:20px;z-index:10050;box-sizing:border-box';
const raidLobbyTitle=document.createElement('h2');raidLobbyTitle.textContent='Jungle Temple Raid';raidLobbyTitle.style.cssText='color:#d6b575;margin:0 0 12px';const raidLobbyStatus=document.createElement('p'),raidLobbyRows=document.createElement('div'),raidLobbyStart=document.createElement('button'),raidLobbyCancel=document.createElement('button');raidLobbyStart.textContent='Start Raid';raidLobbyCancel.textContent='Cancel Raid';raidLobbyStart.style.marginRight='10px';raidLobby.append(raidLobbyTitle,raidLobbyStatus,raidLobbyRows,raidLobbyStart,raidLobbyCancel);document.body.append(raidLobby);
let raidLobbySignature='';function renderRaidLobby(){const show=!!session&&currentBiome===7&&!!raidState&&!raidState.failed&&!raidState.lobbyStarted;if(!show){raidLobby.hidden=true;window.slayerRaidLobbyOpen=false;raidLobbySignature='';return;}if(raidLobby.hidden){keys.clear();raidLobby.hidden=false;}window.slayerRaidLobbyOpen=true;const present=session.isHost?[...raidPartyIds].filter(id=>arenaMembers.get(id)===arenaKey&&!!arenaKey):raidState.presentIds||[];const ids=session.isHost?[...raidPartyIds]:[...members.keys()];const signature=JSON.stringify([ids.map(id=>[id,members.get(id)?.name]),present,session.isHost,raidPartyReady()]);if(signature===raidLobbySignature)return;raidLobbySignature=signature;raidLobbyRows.replaceChildren();for(const id of ids){const row=document.createElement('p'),label=document.createElement('span'),status=document.createElement('span');row.style.cssText='display:flex;justify-content:space-between;margin:8px 0';label.textContent=(members.get(id)?.name||'Party member')+(id===session.you?' (you)':'');status.textContent=present.includes(id)?'Ready':'Waiting to join';status.style.color=present.includes(id)?'#75c58a':'#d6b575';row.append(label,status);raidLobbyRows.append(row);}raidLobbyStatus.textContent='Players present: '+present.length+'/'+ids.length;raidLobbyStart.hidden=!session.isHost;raidLobbyCancel.hidden=!session.isHost;raidLobbyStart.disabled=!raidPartyReady();}
raidLobbyStart.onclick=()=>{if(!session?.isHost||currentBiome!==7||!raidState||raidState.lobbyStarted||!raidPartyReady())return;raidState.lobbyStarted=true;raidPreparing=false;raidState.waveAt=null;renderRaidLobby();publishWorld(performance.now(),true);};raidLobbyCancel.onclick=()=>{if(session?.isHost&&raidState&&!raidState.lobbyStarted)abortRaidParty('Raid preparation cancelled.');renderRaidLobby();};
const owns=()=>!!session&&ready&&owner===session.you&&arenaKey===currentArena();
const follows=()=>!!session&&!!currentArena()&&!owns();
const copy=e=>JSON.parse(JSON.stringify(e,(k,v)=>k==='ach'||k==='pbInvalid'?undefined:v));
function validHitDebuffs(d){return d===undefined||!!d&&typeof d==='object'&&!Array.isArray(d)&&Object.keys(d).every(k=>['poison','stun','breakPower','breakDuration','weaken'].includes(k))&&int(d.poison,0,3)&&[0,3].includes(d.stun)&&[0,30].includes(d.weaken)&&[[0,0],[.3,90],[.4,90],[.5,90]].some(([power,duration])=>d.breakPower===power&&d.breakDuration===duration);}
const times=new Set(['animStart','nextAttack','hitAt','deadAt','smashAt','lastAttack','stunUntil','breakUntil','weakenUntil','at','ends','chargeAt','bleedStart','next','fightStarted']);
function rebase(e,offset){
  function walk(o){if(!o||typeof o!=='object')return;for(const k of Object.keys(o)){
    if(times.has(k)&&typeof o[k]==='number'&&(o[k]!==0||k==='animStart'||k==='deadAt'||k==='at'||k==='fightStarted'))o[k]+=offset;
    else if(typeof o[k]==='object')walk(o[k]);
  }}walk(e);return e;
}
function resetArena(){
  arenaMembers.clear();arenaRooms.clear();participants.clear();arenaCredit.clear();rewarded.clear();hitTimes.clear();seenImpacts.clear();hazardContacts.clear();localPrisons.clear();
  raidPartyIds.clear();raidPreparing=false;raidLobby.hidden=true;window.slayerRaidLobbyOpen=false;raidLobbySignature='';arenaKey=owner=epoch=hostDestination='';seq=received=lastWorld=idCounter=0;ready=false;shadow=[];shadowVersion=-1;joiningHostPortal=false;deathLocked=false;
}
function deliver(id,msg){if(id===session.you)receiveArena(msg);else sendTo(id,'reliable',msg);}
function setPeerArena(id,key){
  const old=arenaMembers.get(id)||'';
  if(old===key)return;
  if(old){
    const room=arenaRooms.get(old);arenaMembers.delete(id);
    if(room){
      room.ids.delete(id);
      if(!room.ids.size)arenaRooms.delete(old);
      else if(room.owner===id){
        room.owner=[...room.ids].find(p=>!room.locked.has(p))||room.ids.values().next().value;
        // Preserve epoch and NPC identities across simulation handoff.
        const transfer={t:'arena-transfer',key:old,owner:room.owner,epoch:room.epoch,seq:room.seq,enemies:room.world?.enemies||[],credit:[...room.credit].map(([id,ids])=>({id,ids:[...ids]})).slice(0,24)};
        for(const p of room.ids)deliver(p,transfer);
      }
    }
  }
  if(!key)return;
  let room=arenaRooms.get(key);
  if(!room){room={owner:id,epoch:crypto.randomUUID(),seq:0,world:null,ids:new Set(),kills:new Set(),locked:new Set(),lockedNames:new Set(),credit:new Map()};arenaRooms.set(key,room);}
  room.ids.add(id);arenaMembers.set(id,key);
  if(room.lockedNames.has(members.get(id)?.name))room.locked.add(id);
  deliver(id,{t:'arena-lock',key,locked:room.locked.has(id)});
  deliver(id,{t:'arena-owner',key,owner:room.owner,epoch:room.epoch});
  if(room.world&&id!==room.owner)deliver(id,room.world);
}
function sendArena(msg){if(!session)return;if(session.isHost)hostArena(session.you,msg);else sendTo(session.hostId,'reliable',msg);}
function closeEmptyArena(){
  if(hostDestination&&!arenaRooms.has(hostDestination)){hostDestination='';deathLocked=false;broadcast('reliable',{t:'arena-destination',key:''});}
}
function hostArena(from,msg){
  if(msg.t==='arena-enter'){
    if(!msg.key){if(raidKey(hostDestination)&&raidPartyIds.has(from)&&arenaMembers.get(from)===hostDestination){abortRaidParty('Raid abandoned.');return;}setPeerArena(from,'');closeEmptyArena();}
    else if(from===session.you&&msg.key!==hostDestination){
      const wasRaid=raidKey(hostDestination),nextRaid=raidKey(msg.key);
      if(nextRaid&&!wasRaid){raidPartyIds=new Set(members.keys());raidPreparing=Number(msg.key.split('|')[0])===7&&!raidState?.lobbyStarted;}
      for(const id of [...arenaMembers.keys()])if(id!==session.you)setPeerArena(id,'');
      hostDestination=msg.key;setPeerArena(from,msg.key);
      if(nextRaid){for(const id of members.keys())if(id!==session.you)deliver(id,{t:'arena-destination',key:hostDestination,raidJoin:!raidPreparing&&raidPartyIds.has(id),raidPrepare:raidPreparing&&raidPartyIds.has(id)});}
      else{raidPartyIds.clear();raidPreparing=false;broadcast('reliable',{t:'arena-destination',key:hostDestination});}
    }else if(msg.key===hostDestination&&arenaRooms.has(msg.key)&&(!raidKey(msg.key)||raidPartyIds.has(from)))setPeerArena(from,msg.key);
    else sendTo(from,'reliable',{t:'arena-destination',key:hostDestination,raidPrepare:raidPreparing&&raidPartyIds.has(from)});
    return;
  }
  const room=arenaRooms.get(msg.key);
  if(!room||!room.ids.has(from)||room.epoch!==msg.epoch)return;
  if(msg.t==='arena-unique'){
    if(room.locked.has(from)||!msg.enemy.startsWith('npc:'+room.epoch+':')||!bossMeta[msg.boss]||!isUniqueLoot(msg.item,msg.boss)||!claimOnce('unique-relay|'+from+'|'+msg.id))return;
    for(const p of room.ids)if(p!==from)deliver(p,{...msg,from});return;
  }
  if(msg.t==='arena-death'){
    if(raidKey(msg.key)){abortRaidParty('A party member died or abandoned the raid.');return;}
    if(!bossMeta[msg.key.slice(msg.key.indexOf('|')+1)])return;
    room.locked.add(from);room.lockedNames.add(members.get(from)?.name);
    for(const ids of room.credit.values())ids.delete(from);
    deliver(from,{t:'arena-lock',key:msg.key,locked:true});
    // A dead simulator relinquishes ownership as soon as it reports death.
    setPeerArena(from,'');
    if(room.ids.size&&[...room.ids].every(p=>room.locked.has(p))){
      for(const p of [...room.ids])setPeerArena(p,'');
    }
    closeEmptyArena();return;
  }
  if(msg.t==='arena-splats'){
    if(room.locked.has(from))return;
    for(const p of room.ids)if(p!==from)deliver(p,msg);
    return;
  }
  if(msg.t==='arena-hit'){
    if(room.locked.has(from))return;
    // Only NPC identities from this encounter may be damaged. Never relay a player ID.
    if(!isNpcId(msg.enemy)||room.ids.has(msg.enemy)||!msg.enemy.startsWith('npc:'+room.epoch+':'))return;
    if(from!==room.owner)deliver(room.owner,{t:msg.t,key:msg.key,epoch:msg.epoch,enemy:msg.enemy,damage:msg.damage,siphon:msg.siphon===true,reflection:msg.reflection===true,defence:msg.defence,debuffs:msg.debuffs,from});
    return;
  }
  if(from!==room.owner)return;
  if(msg.t==='arena-impact'||msg.t==='arena-special-end'){for(const p of room.ids)if(p!==from&&!room.locked.has(p))deliver(p,msg);return;}
  if(msg.t==='arena-world'){
    if(msg.seq<=room.seq)return;
    room.seq=msg.seq;room.world=msg;
    room.credit=new Map(msg.enemies.map(e=>[e.mpId,new Set(Array.isArray(e.mpCredit)?e.mpCredit.filter(id=>isId(id)&&!room.locked.has(id)).slice(0,MAX_PLAYERS):[])]));
    for(const p of room.ids)if(p!==from)deliver(p,msg);
  }else if(msg.t==='arena-kill'){
    if(!msg.enemy.mpId.startsWith('npc:'+room.epoch+':')||room.kills.has(msg.enemy.mpId)||!validNexRewardSource(msg.key,msg.enemy,room.world?.enemies.find(e=>e.mpId===msg.enemy.mpId)))return;
    room.kills.add(msg.enemy.mpId);
    if(room.kills.size>256)room.kills.delete(room.kills.values().next().value);
    const eligible=msg.eligible.filter(p=>room.ids.has(p)&&!room.locked.has(p));
    for(const p of room.ids)if(p!==from)deliver(p,{...msg,eligible});
    if(msg.enemy.boss){const unlock=[...room.locked];room.locked.clear();room.lockedNames.clear();for(const p of new Set([...room.ids,...unlock]))if(members.has(p))deliver(p,{t:'arena-lock',key:msg.key,locked:false});}
  }
}
function raidPartyReady(){if(!session||!isRaidArea())return true;if(!ready||arenaKey!==currentArena()||!raidState||raidState.failed)return false;return session.isHost?raidPartyIds.size>0&&[...raidPartyIds].every(id=>arenaMembers.get(id)===arenaKey):raidState.partyReady===true;}
function abortRaidParty(reason){if(!session?.isHost)return;hostDestination='';raidPartyIds.clear();raidPreparing=false;for(const id of [...arenaMembers.keys()])setPeerArena(id,'');broadcast('reliable',{t:'arena-destination',key:''});raidLeave(reason);arenaKey=owner=epoch='';ready=false;}
function requestRaidAbort(){if(!session)return;if(session.isHost)abortRaidParty('Raid failed or abandoned.');else if(arenaKey&&epoch)sendArena({t:'arena-death',key:arenaKey,epoch});}
function identify(e){if(!isNpcId(e.mpId))e.mpId='npc:'+epoch+':'+(++idCounter);return e.mpId;}
function participate(e,id){const k=identify(e);if(!participants.has(k))participants.set(k,new Set());participants.get(k).add(id);}
function receiveArena(msg){
  if(!session)return;
  if(msg.t==='arena-destination'){
    if(session.isHost)return;
    if(hostDestination!==msg.key)deathLocked=false;
    hostDestination=msg.key;raidPreparing=msg.raidPrepare===true;
    if(raidKey(msg.key)){
      if(raidPreparing){if(currentArena()!==msg.key&&currentBiome!==0)returnGuestToHub();portalNotice('Raid preparation is open — use the Nexus Portal to join.');return;}
      if(!msg.raidJoin){if(isRaidArea())raidLeave('Raid ended.');return;}
      const i=Number(msg.key.split('|')[0]),expected=msg.key,activeSession=session;
      if(currentArena()===expected)return;
      void raidAssets().then(ok=>{if(session!==activeSession||hostDestination!==expected)return;if(!ok||slayerLevel<50||hp<=0){portalNotice(raidAssetError||'Raid entry requires level 50 and a living character.');return;}if(raidEnter(i,!isRaidArea()))arenaFrame(performance.now());});
      return;
    }
    if(isRaidArea()){raidLeave('Raid ended.');return;}
    if(currentBiome!==0&&currentArena()!==hostDestination)returnGuestToHub();
    return;
  }
  if(msg.t==='arena-lock'){if(msg.key===hostDestination||msg.key===currentArena()){deathLocked=msg.locked;if(!msg.locked&&currentArena())portalNotice('Boss defeated. You may leave the safe zone.');}return;}
  if(msg.key!==arenaKey||msg.key!==currentArena())return;
  if(msg.t==='arena-unique'){
    if(!ready||msg.epoch!==epoch||msg.from===session.you||!claimOnce('unique-view|'+msg.from+'|'+msg.id))return;
    const name=members.get(msg.from)?.name;if(name)sessionLog(name+' has received '+msg.item+(msg.count>1?' x'+msg.count:'')+'!');return;
  }
  if(msg.t==='arena-transfer'){
    owner=msg.owner;epoch=msg.epoch;ready=true;participants.clear();hitTimes.clear();shadow=[];shadowVersion=-1;
    for(const c of msg.credit)participants.set(c.id,new Set(c.ids));
    if(owns()){
      if(msg.enemies.length){const prior=new Map(enemies.map(e=>[e.mpId,e.ach]));enemies=msg.enemies.map(e=>{const next=rebase(copy(e),clock);if(prior.get(next.mpId))next.ach=prior.get(next.mpId);return next;});}
      idCounter=Math.max(0,...enemies.map(e=>Number(e.mpId.split(':').at(-1))||0));
      seq=Math.max(seq,received,Number(msg.seq)||0);enemy=nearestEnemy();
    }return;
  }
  if(msg.t==='arena-impact'||msg.t==='arena-special-end'){
    if(!ready||msg.epoch!==epoch||owns()||deathLocked||hp<=0||x<=safeX||!claimOnce(msg.id))return;
    const e=rebase(copy(msg.enemy),clock),local=enemies.find(v=>v.mpId===e.mpId);if(local?.boss)e.ach=achGear(local);if(msg.t==='arena-impact'){if(isRangedBoss(e)||!e.mpTarget||e.mpTarget===session.you)applyEnemyImpact(e,msg.smashing,msg.guthanSpecial);}
    else applySharedSpecialEnd(e);return;
  }
  if(msg.t==='arena-splats'){for(const h of msg.hits)splats.push({x:h.x,y:h.y,t:clock+h.delay,text:h.amount,color:h.color,tint:h.tint});return;}
  if(msg.t==='arena-owner'){
    if(epoch===msg.epoch)return;
    const wasReady=ready;
    owner=msg.owner;epoch=msg.epoch;seq=received=idCounter=lastWorld=0;ready=true;
    participants.clear();hitTimes.clear();shadow=[];shadowVersion=-1;
    if(owns()){
      if(!wasReady||!enemies.length)originalSpawn();
      for(const e of enemies){delete e.mpId;identify(e);}
    }else if(!wasReady){enemies=[];enemy=null;}
    return;
  }
  if(!ready||msg.epoch!==epoch)return;
  if(msg.t==='arena-world'&&!owns()){
    if(msg.seq<=received)return;
    received=msg.seq;
    const old=new Map(enemies.map(e=>[e.mpId,e])),fresh=[];
    for(const wire of msg.enemies){
      if(!wire.mpId.startsWith('npc:'+epoch+':'))continue;
      const data=rebase(copy(wire),clock),e=old.get(data.mpId);observeFarmingDamage(data);
      if(e){for(const k of Object.keys(e))if(k!=='ach'&&k!=='pbInvalid'&&!Object.hasOwn(data,k))delete e[k];Object.assign(e,data);fresh.push(e);}
      else fresh.push(data);
    }
    enemies=fresh;enemy=nearestEnemy();if(isRaidArea()&&raidState){raidState.wave=msg.raidWave;raidState.cleared=msg.raidCleared;raidState.partyReady=msg.raidReady;raidState.firstPending=msg.raidFirst;raidState.lobbyStarted=msg.raidStarted;raidState.presentIds=msg.raidPresent;if(msg.raidStarted)raidPreparing=false;raidState.waveAt=msg.raidDelay>0?clock+msg.raidDelay:null;renderRaidLobby();}
  }else if(msg.t==='arena-hit'&&owns()){
    const e=enemies.find(e=>validEnemy(e)&&e.mpId===msg.enemy&&e.hp>0),sample=members.get(msg.from)?.samples.at(-1);
    if(!e||!sample||sample.biome!==currentBiome||sample.x<=safeX||(!(msg.reflection&&isRangedBoss(e))&&Math.abs(sample.x-e.x)>450)||(!(msg.reflection&&isRangedBoss(e))&&Math.abs(sample.y)>100))return;
    const key=msg.from+'|'+msg.enemy+(msg.reflection?'|reflection':''),now=performance.now();
    if(!msg.reflection&&now-(hitTimes.get(key)??-10000)<100)return;
    hitTimes.set(key,now);
    if(nexSiphoning(e)){nexSiphonHeal(e,msg.damage,clock,true);return;}
    if(msg.siphon||isNex(e)&&e.nexSpecial)return;
    const amount=Math.min(e.hp,msg.damage);
    participate(e,msg.from);creditBossDamage(e,msg.from,amount,msg.defence);e.hp-=amount;interruptRegeneration();if(msg.reflection)showElysianReflection(e,amount);
    // The attacking client's hitsplats arrive through arena-splats.
    if(e.hp===0)finishEnemyKill(e);
    else {const d=msg.debuffs;if(d&&validHitDebuffs(d)){for(let i=0;i<d.poison;i++)applyVenom(e,clock);if(d.stun)e.stunUntil=Math.max(e.stunUntil||0,clock+d.stun);if(d.breakDuration){e.breakPower=d.breakPower;e.breakUntil=clock+d.breakDuration;}if(d.weaken)e.weakenUntil=clock+d.weaken;}if(!msg.reflection&&!e.hitAt&&!e.smashAt&&e.anim<5)enemyAnim(e,3);}
  }else if(msg.t==='arena-kill'&&!owns()){
    if(!validNexRewardSource(msg.key,msg.enemy,enemies.find(e=>e.mpId===msg.enemy.mpId)))return;
    observeFarmingDamage(msg.enemy);logFightDamage(msg.enemy);
    if(deathLocked||hp<=0||!msg.eligible.includes(session.you)||rewarded.has(msg.enemy.mpId))return;
    rewarded.add(msg.enemy.mpId);
    if(rewarded.size>256)rewarded.delete(rewarded.values().next().value);
    const e=rebase(copy(msg.enemy),clock),local=enemies.find(o=>o.mpId===e.mpId);if(local&&Number.isSafeInteger(e.bossKillMs))local.bossKillMs=e.bossKillMs;
    if(local?.ach)e.ach=local.ach;e.pbInvalid=!!local?.pbInvalid;
    e.killRecorded=false;e.hp=0;
    rewarding=true;try{originalKill(e);}finally{rewarding=false;}
  }
}
const originalSpawn=spawnEnemy,originalUpdate=updateEnemies,originalAttack=combatAttack,originalKill=finishEnemyKill,originalCollision=resolvePlayerCollision;
const originalOpenPortal=openPortal,originalEnterPortal=enterPortalHunt,originalOpenHunt=openHunt,originalTrigger=trigger,originalSafeEntry=safeZoneEntryX;
trigger=function(a){
  if(a==='Player Death'&&act!==a&&session&&isRaidArea()){requestRaidAbort();if(raidState)raidState.failed=true;}
  if(a==='Player Death'&&act!==a&&session&&arenaKey&&ready&&bossMeta[huntTarget]){
    damageLogEvent('multiplayer-death','Death before encounter handoff',hp,0,null,{lastDamage:damageLogLastEvent});
    if(owns())publishWorld(performance.now(),true);
    deathLocked=true;sendArena({t:'arena-death',key:arenaKey,epoch});
  }
  return originalTrigger(a);
};
safeZoneEntryX=function(proposed){return session&&deathLocked&&currentArena()?Math.min(safeX-1,proposed):originalSafeEntry(proposed);};
function portalNotice(message){notice=message;noticeUntil=clock+4;setStatus(message);}
function returnGuestToHub(){
  if(currentBiome===0)return;
  if(isRaidArea()){raidLeave('Raid ended.');return;}
  // Preserve the normal death flow rather than cancelling a fatal hit.
  if(hp<=0||act==='Player Death')return;
  achRun=0;huntTarget=null;closeHunt();clearGroundLoot();hubRegenAt=null;
  resetCombatInput();currentBiome=0;floor=435;x=HUB_PORTAL_X;y=vy=0;act='';
  clearZamorakBuff();keys.clear();enemies=[];enemy=null;enemyBiome=0;splats=[];
  manualTarget=retaliationTarget=null;closeLoot();closeDialogue();closePortal();saveProgress();
}
openPortal=function(){
  if(!session)return originalOpenPortal();
  if(session.isHost&&!hostDestination)return originalOpenPortal();
  if(session.isHost&&hostDestination&&!deathLocked){
    // E rejoins by default; holding Shift while pressing E opens the destination picker.
    if(keys.has('ShiftLeft')||keys.has('ShiftRight'))return originalOpenPortal();
  }
  keys.clear();
  if(!hostDestination){portalNotice('Waiting for the party host to start an instance.');return;}
  if(raidKey(hostDestination)){if(!session.isHost&&raidPreparing&&currentBiome===0&&Number(hostDestination.split('|')[0])===7){const expected=hostDestination,activeSession=session;void raidAssets().then(ok=>{if(session!==activeSession||hostDestination!==expected||!raidPreparing||currentBiome!==0)return;if(!ok||slayerLevel<50||hp<=0){portalNotice(raidAssetError||'Raid entry requires level 50 and a living character.');return;}if(raidEnter(7,true))arenaFrame(performance.now());});return;}portalNotice('Raid already in progress. Wait for the next run.');return;}
  const split=hostDestination.indexOf('|'),biome=Number(hostDestination.slice(0,split)),name=hostDestination.slice(split+1);
  if(!huntEligible(name,biome)){portalNotice('You do not meet the requirements for the host’s hunt.');return;}
  if(!biomeArt[biome]?.complete||!biomeArt[biome]?.naturalWidth){portalNotice('Destination artwork is still loading. Try again.');return;}
  selectedBiome=biome;joiningHostPortal=true;
  try{originalEnterPortal(name);}finally{joiningHostPortal=false;}
  if(currentArena()===hostDestination){arenaFrame(performance.now());portalNotice(deathLocked?'You died during this encounter. Wait in the safe zone until the boss dies.':'Joined the '+name+' instance.');}
};
enterPortalHunt=function(chosen){
  if(session&&!session.isHost&&!joiningHostPortal){closePortal();portalNotice('Only the party host can choose a destination.');return;}
  const result=originalEnterPortal(chosen);
  if(session?.isHost)arenaFrame(performance.now());
  return result;
};
openHunt=function(){
  if(session&&!session.isHost){portalNotice('Only the party host can change the active hunt.');return;}
  return originalOpenHunt();
};
function arenaFrame(now){
  const key=currentArena();
  if(deathLocked&&key){x=Math.min(x,safeX-1);manualTarget=retaliationTarget=null;}
  if(key&&key!==hostDestination&&!session.isHost){if(raidKey(key)&&raidKey(hostDestination))return;returnGuestToHub();return;}
  if(key!==arenaKey){
    seenImpacts.clear();hazardContacts.clear();localPrisons.clear();
    arenaKey=key;owner=epoch='';ready=false;received=seq=idCounter=0;arenaCredit.clear();
    participants.clear();hitTimes.clear();shadow=[];shadowVersion=-1;
    if(key){enemies=[];enemy=null;}
    sendArena({t:'arena-enter',key});
  }
  renderRaidLobby();publishWorld(now);
}
function publishWorld(now,force=false){
  const key=currentArena();
  if(!owns()||!key||(!force&&now-lastWorld<100))return;
  lastWorld=now;
  const world=enemies.slice(0,24).map(e=>{identify(e);return {...rebase(copy(e),-clock),mpCredit:[...(participants.get(e.mpId)||[])]};});
  const msg={t:'arena-world',key,epoch,seq:++seq,enemies:world};if(isRaidArea()&&raidState)Object.assign(msg,{raidWave:raidState.wave,raidCleared:raidState.cleared,raidReady:raidPartyReady(),raidFirst:!!raidState.firstPending,raidStarted:!!raidState.lobbyStarted,raidPresent:[...raidPartyIds].filter(id=>arenaMembers.get(id)===key),raidDelay:raidState.waveAt===null?0:Math.min(5,Math.max(0,raidState.waveAt-clock))});
  if(new TextEncoder().encode(JSON.stringify(msg)).length<15500)sendArena(msg);
}
spawnEnemy=function(){if(session&&currentArena())return;return originalSpawn();};
resolvePlayerCollision=function(){if(session&&deathLocked&&currentArena()){x=Math.min(x,safeX-1);return;}if(follows()){x=treeSentinelBoundary(qbdPlayerBoundary(x));return;}return originalCollision();};
updateEnemies=function(dt){
  if(session&&deathLocked&&currentArena())return;
  if(session&&isRaidArea()&&!raidPartyReady())return;
  if(!session||!currentArena()||owns())return originalUpdate(dt);
  if(!ready||arenaKey!==currentArena())return;
  // Followers never run originalUpdate: only the owner schedules or moves NPCs.
  if(currentBiome!==6||hp<=0){shadowUntil=iceUntil=smokeUntil=0;}
  if(clock<smokeUntil&&clock>=smokeTick&&hp>0){smokeTick+=2;const d=Math.min(hp,resolveIncomingDamage(Math.max(1,Math.round(maxHP()*.03)),null,'hazard'));achDamage(true);hp=loggedHP(hp-d,'Nex smoke damage over time',enemies.find(isNex)||null);splats.push({x,y:floor-155-y,t:clock,text:d,color:'#fff',tint:'purple'});if(!hp)trigger('Player Death');saveProgress();}
  if(hp<=0||x<=safeX)return;
  for(const e of enemies){if(e.hp<=0||hp<=0)continue;if(e.boss&&(e.hp<e.max||e.nexSpecial||e.hitAt||Math.abs(e.x-x)<=enemyAttackRange(e,18)))achGear(e);sharedHazards(e);}
  resolvePlayerCollision();enemy=nearestEnemy();

};
function sharedDamage(e,amount,source,tint,kind='normal'){
  acquireRetaliation(e);if(deathEssenceActive())return;const actual=Math.min(hp,Math.max(0,amount));if(!actual)return;
  ccDamage(e,kind);hp=loggedHP(hp-actual,source,e,{sharedSnapshot:received});
  splats.push({x:x+(lastShieldAbsorbed?22:0),y:floor-155-y,t:clock,text:actual,color:'#fff',tint});
  if(!hp)trigger('Player Death');saveProgress();
}
function sharedHazards(e){
  const a=e.nexSpecial;
  if(a&&a.mpAttack){
    const id=e.mpId+'|'+a.mpAttack;
    if(claimOnce(id+'|notice')){notice=a.siphon?'A Siphon should solve this!':NEX_QUOTES[a.phase];noticeUntil=a.ends;}
    if(a.phase===0&&e.anim===1&&clock>=a.chargeAt&&clock<a.ends&&Math.abs(x-e.x)<=55&&y<85&&claimOnce(e.mpId+'|charge|'+a.mpAttack))nexSpecialDamage(e,2.5);
    if(a.phase===1){for(let tick=1;tick<=6&&hp>0;tick++)if(clock>=a.bleedStart+tick*.5&&claimOnce(id+'|bleed|'+tick))sharedDamage(e,resolveIncomingDamage(isHardNex(e)?35:20,e,'hazard'),'Nex shadow bleed','red','bleed');}
    if(a.phase===3){const prison=personalIceKey(e);if(!localPrisons.has(prison)){localPrisons.set(prison,0);iceUntil=a.ends;y=vy=0;act='';stopHeldAttack();keys.clear();}if(personalIceCount(e)>=5)iceUntil=0;}
  }
  const eruption=e.eruption;
  if(eruption?.mpAttack&&clock>=eruption.at&&clock<eruption.at+.9&&eruption.sites.some(v=>Math.abs(v-x)<=JAD_RADIUS)&&claimOnce(e.mpId+'|'+eruption.mpAttack))sharedDamage(e,boonDamage(resolveIncomingDamage(Math.max(1,Math.round(bossSpecialBase(e)*5*(clock<(e.weakenUntil||0)?.7:1))),e,'hazard')),'Jad eruption');
  const combo=e.toragCombo;
  if(combo?.mpAttack){for(let j=0;j<5&&hp>0;j++)if(clock>=combo.at+j*.25&&claimOnce(e.mpId+'|'+combo.mpAttack+'|'+j)&&Math.abs(e.x-x)<=minCombatDistance(e)+18){const r=enemyAttackRoll(e,bossSpecialBase(e)*1.25*(clock<(e.weakenUntil||0)?.7:1));sharedDamage(e,boonDamage(resolveIncomingDamage(r.damage,e)),'Torag combo');}}
  for(const w of e.qbdWalls||[]){if(!w.mpAttack)continue;const id=e.mpId+'|'+w.mpAttack,old=hazardContacts.get(id)??w.x;hazardContacts.set(id,w.x);const d=qbdFireWallDamage(qbdWallDamageAt(old,w.x,x,floor-y,qbdWallGeometry(floor)));if(d&&claimOnce(id))sharedDamage(e,boonDamage(d),'Queen Black Dragon fire wall');}
  for(const b of e.lavaBalls||[]){if(!b.mpAttack)continue;const id=e.mpId+'|'+b.mpAttack,old=hazardContacts.get(id)||{contact:false,at:-Infinity};const px=Math.max(x-25,Math.min(x+25,b.x)),py=Math.max(floor-y-145,Math.min(floor-y,b.y)),touch=(b.x-px)**2+(b.y-py)**2<=WYRM_LAVA_RADIUS**2;if(touch&&!old.contact&&clock>=old.at+1){old.at=clock;sharedDamage(e,resolveIncomingDamage(250,e,'hazard'),'Wildy Wyrm lava ball');}old.contact=touch;hazardContacts.set(id,old);}
}
function applySharedSpecialEnd(e){
  const a=e.nexSpecial;if(!a||!a.mpAttack||!claimOnce(e.mpId+'|end|'+a.mpAttack))return;
  if(a.phase===1&&(e.x-x)*dir>=0)nexSpecialDamage(e,4);
  if(a.phase===2&&!a.siphon&&Math.abs(x-a.anchor)<250)nexSpecialDamage(e,isHardNex(e)?6:2.3,false);
  if(a.phase===3){if(personalIceCount(e)<5)nexSpecialDamage(e,8);iceUntil=0;}
  ccNexPhaseComplete(e,a);
}
const originalClickPrison=clickNexPrison;
clickNexPrison=function(event){
  if(!session||!currentArena())return originalClickPrison(event);
  const e=nexActive(),a=e?.nexSpecial;if(!a||a.phase!==3)return false;
  if(!nexIcePrisonActive())return false;
  const id=personalIceKey(e),r=c.getBoundingClientRect(),px=(event.clientX-r.left)*WORLD_WIDTH/r.width,py=(event.clientY-r.top)*WORLD_HEIGHT/r.height,b=nexPrisonBounds();
  if(clock<a.ends&&px>=b.left&&px<=b.right&&py>=b.top&&py<=b.bottom){const count=Math.min(5,(localPrisons.get(id)||0)+1);localPrisons.set(id,count);if(count===5){iceUntil=0;updateEffectsHUD(performance.now());notice='Ice prison destroyed!';noticeUntil=clock+2;}}
  return true;
};
combatAttack=function(){
  if(!session||!currentArena())return originalAttack();
  if(deathLocked||!ready||arenaKey!==currentArena()||(isRaidArea()&&!raidPartyReady()))return false;
  // Player avatars are render-only and must never enter the combat target array.
  if(owns())for(const e of enemies)if(Object.hasOwn(monsterConfig,e.name))identify(e);
  enemies=enemies.filter(e=>validEnemy(e)&&e.mpId.startsWith('npc:'+epoch+':'));
  if(manualTarget&&!enemies.includes(manualTarget))manualTarget=null;
  if(retaliationTarget&&!enemies.includes(retaliationTarget))retaliationTarget=null;
  const before=enemies.map(e=>({e,hp:e.hp,state:JSON.parse(JSON.stringify(e))})),splatStart=splats.length;
  if(owns()){
    localAttack=true;
    try{return originalAttack();}
    finally{localAttack=false;for(const b of before)if(b.e.hp<b.hp&&b.e.hp>0)participate(b.e,session.you);shareSplats(splatStart,before.map(b=>b.e));}
  }
  predicting=true;
  try{return originalAttack();}
  finally{
    for(const b of before){
      const damage=Math.max(0,b.hp-b.e.hp),healed=Math.max(0,b.e.hp-b.hp),ach=b.e.ach;const changed=(k)=>b.e[k]!==b.state[k],duration=k=>changed(k)?Math.max(0,Math.round((b.e[k]||0)-clock)):0,breakDuration=duration('breakUntil');const debuffs={poison:Math.min(3,Math.max(0,(b.e.poison?.length||0)-(b.state.poison?.length||0))),stun:duration('stunUntil'),breakPower:breakDuration?b.e.breakPower:0,breakDuration,weaken:duration('weakenUntil')};
      for(const k of Object.keys(b.e))if(!Object.hasOwn(b.state,k))delete b.e[k];
      Object.assign(b.e,b.state);if(ach)b.e.ach=ach;
      if((damage>0||healed>0)&&isNpcId(b.e.mpId))sendArena({t:'arena-hit',key:arenaKey,epoch,enemy:b.e.mpId,damage:Math.min(1000000,Math.round(damage||healed)),defence:totals(b.e)[1],siphon:healed>0,debuffs:validHitDebuffs(debuffs)?debuffs:undefined});
    }
    shareSplats(splatStart,before.map(b=>b.e));
    predicting=false;enemy=nearestEnemy();
  }
};
function shareSplats(start,targets){
  const hits=[];
  for(const h of splats.slice(start)){
    if(h.tint==='elysianReflection'||h.tint==='bloodShield'||!num(Number(h.text),0,1000000)||!['#fff','#ffd05b','#f3ce80'].includes(h.color))continue;
    const e=targets.slice().sort((a,b)=>Math.abs(a.x-h.x)-Math.abs(b.x-h.x))[0];
    if(!e||Math.abs(e.x-h.x)>100)continue;
    if(e.boss)h.x=Math.max(25,Math.min(WORLD_WIDTH-25,h.x+Math.max(-105,Math.min(105,(x-e.x)*.55))));
    hits.push({x:h.x,y:h.y,delay:Math.max(0,Math.min(2,h.t-clock)),amount:Number(h.text),color:h.color,tint:h.tint==='poison'?'poison':undefined});
  }
  if(hits.length)sendArena({t:'arena-splats',key:arenaKey,epoch,hits:hits.slice(0,24)});
}
finishEnemyKill=function(target){
  if(rewarding||!session||!currentArena())return originalKill(target);
  if(!owns()||predicting||target.killRecorded||!validNexRewardSource(currentArena(),target))return;
  identify(target);if(localAttack)participate(target,session.you);
  if(target.boss&&Number.isFinite(target.fightStarted))target.bossKillMs=Math.max(1,Math.round((clock-target.fightStarted)*1000));const eligible=[...(participants.get(target.mpId)||[])],wire=rebase(copy(target),-clock);logFightDamage(target);
  if(eligible.includes(session.you)&&!deathLocked&&hp>0)originalKill(target);
  else{
    target.killRecorded=true;target.deadAt=clock;target.hitAt=target.smashAt=0;
    target.poison=target.eruption=target.toragCombo=target.nexSpecial=null;
    target.lavaBalls=[];target.qbdWalls=[];target.qbdWarning=target.qbdPendingWalls=0;
    enemyAnim(target,4);
  }
  participants.delete(target.mpId);
  sendArena({t:'arena-kill',key:arenaKey,epoch,enemy:wire,eligible});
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
