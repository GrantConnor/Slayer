// Party test bed: starts a local signaling server and several game windows on this PC,
// then hosts and joins a party on its own, the way players would (through the Party panel).
//
//   npm run party                  windows stay open for hand testing
//                                  keys: r = reload every window and re-form the party, q = quit
//   npm run test:party             3 players: checks the party forms, position updates flow,
//                                  the leader opens an instance from the Nexus portal, the others
//                                  join it and everyone's hits land, then the
//                                  leader leaves and the others carry on under a new leader; exits 0 or 1
//                                  Uses fresh characters: a copied end-game save kills goblins
//                                  before they can swing, so aggro could not be checked.
//
//   npm run test:trade             2 players in the Hub: P1 starts with one Armadyl godsword, P2 with an
//                                  empty bag. P1 right-clicks P2 and asks to trade, P2 clicks the request in
//                                  the chat, P1 offers the godsword, both press Accept. Checks the godsword
//                                  moved in game and in both saves on disk; exits 0 or 1.
//
//   npm run party -- --nex         2 players with god mode in a Nex instance, entered through the
//                                  portal. Nex is kept in her Smoke phase, so her dash comes round
//                                  every few attacks: watch P2's window to judge how smoothly a
//                                  follower draws a fast-moving monster. Windows stay open.
//
// Options: --players N (2-4; default 2, test:party uses 3)
//          --nex      the Nex dash scenario above (not with --check)
//          --trade    the trade check above (2 players, copies of your real save, implies --check)
//          --remote   use the deployed signaling Worker instead of a local `wrangler dev`
//          --fresh    new characters instead of copies of your real save
//
// Your real save is only ever copied. Each window has its own profile (Slayer Hub-profile-partyN).
// Everything runs on one PC, so the link has ~1 ms latency and no loss: this tests the
// party logic, not how it feels over the internet.
import {spawn, execFileSync} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {launchGame, waitForBoot, sessionProblems, realSave, root, sleep} from './lib/game.mjs';

const DEPLOYED_SIGNALING = 'https://netcode-signaling.kwuasimoto.workers.dev';
const BOOT_TIMEOUT_MS = 90_000;
const STEP_TIMEOUT_MS = 20_000;
const appData = process.env.APPDATA || path.join(os.homedir(), '.config');

const {values: opts} = parseArgs({options: {
  players: {type: 'string', default: '2'},
  remote: {type: 'boolean', default: false},
  fresh: {type: 'boolean', default: false},
  check: {type: 'boolean', default: false},
  nex: {type: 'boolean', default: false},
  trade: {type: 'boolean', default: false},
}});
if (opts.trade) {
  if (opts.nex || opts.fresh || !fs.existsSync(realSave)) {
    console.error('--trade needs copies of your real save: not with --nex or --fresh, and the save must exist.');
    process.exit(2);
  }
  opts.check = true;
  opts.players = '2';
}
if (opts.nex && opts.check) {
  console.error('--nex is for watching, not a pass/fail check; run it without --check.');
  process.exit(2);
}
const count = Number(opts.players);
if (!Number.isInteger(count) || count < 2 || count > 4) {
  console.error('--players must be 2, 3 or 4 (the party cap is 4).');
  process.exit(2);
}

const failures = [];
const fail = (who, detail) => {
  failures.push(`${who}: ${detail}`);
  if (!opts.check) console.error(`[${who}] ${detail}`);
};
let signaling = null; // {url, stop}
const players = [];   // {label, name, game, cdp}
let shuttingDown = false;

// ---------- signaling ----------

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer().once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const {port} = srv.address(); srv.close(() => resolve(port)); });
  });
}

async function startSignaling() {
  if (opts.remote) return {url: DEPLOYED_SIGNALING, stop() {}};
  const wrangler = path.join(root, 'signaling', 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (!fs.existsSync(wrangler)) throw Error('signaling/ is not installed. Run `npm ci --prefix signaling` once, then try again.');
  const port = await freePort();
  const child = spawn(process.execPath, [wrangler, 'dev', '--port', String(port), '--ip', '127.0.0.1', '--log-level', 'warn'], {
    cwd: path.join(root, 'signaling'), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  let exited = false;
  child.on('exit', code => {
    exited = true;
    if (!shuttingDown) fail('signaling', `wrangler dev exited (code ${code}):\n${output.trim()}`);
  });
  const stop = () => {
    if (exited || !child.pid) return;
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {stdio: 'ignore'});
    else child.kill('SIGKILL');
  };
  const url = `http://127.0.0.1:${port}`;
  const end = Date.now() + 60_000;
  while (Date.now() < end && !exited) {
    // Any HTTP answer means the Worker is up (a GET on /parties is refused with 405).
    if (await fetch(url + '/parties').then(() => true, () => false)) return {url, stop};
    await sleep(250);
  }
  stop();
  throw Error(`local signaling server did not start within 60 s:\n${output.trim()}`);
}

// ---------- game windows ----------

// Writes the profile's save before the game starts, so the name survives reloads.
function prepareProfile(profile, name, edit) {
  const dataDir = path.join(appData, 'Slayer Hub-profile-' + profile);
  fs.rmSync(dataDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  if (opts.fresh || !fs.existsSync(realSave)) return;
  const save = JSON.parse(fs.readFileSync(realSave, 'utf8'));
  save.playerName = name;
  save.musicVolume = 0; // several windows playing music at once is just noise
  edit?.(save);
  fs.mkdirSync(path.join(dataDir, 'saves'), {recursive: true});
  fs.writeFileSync(path.join(dataDir, 'saves', 'character.json'), JSON.stringify(save, null, 2));
}

async function startPlayer(i) {
  const label = i === 0 ? 'P1 host' : `P${i + 1}`;
  const name = `Player ${i + 1}`;
  const profile = `party${i + 1}`;
  prepareProfile(profile, name, opts.trade ? TRADE_SEEDS[i] : undefined);
  const game = launchGame(profile, {
    keep: true,
    // Windows tile on the main monitor: side by side, or 2x2 for three or four players.
    env: {SLAYER_SIGNALING_URL: signaling.url, SLAYER_TILE: `${i + 1}/${count}`},
    onExit: code => {
      if (shuttingDown) return;
      if (opts.check) fail(label, `game exited (code ${code})`);
      else console.log(`[${label}] window closed.`);
    },
  });
  const cdp = await game.connect();
  const describe = a => a.value !== undefined ? String(a.value) : a.description ?? a.type;
  cdp.on('Runtime.exceptionThrown', ({exceptionDetails: e}) => fail(label, 'uncaught: ' + (e.exception?.description || e.text)));
  cdp.on('Runtime.consoleAPICalled', ({type, args}) => { if (type === 'error') fail(label, 'console.error: ' + args.map(describe).join(' ')); });
  cdp.on('Page.javascriptDialogOpening', ({type, message}) => {
    fail(label, `dialog ${type}: ${message}`);
    cdp.send('Page.handleJavaScriptDialog', {accept: true});
  });
  cdp.on('Inspector.targetCrashed', () => fail(label, 'renderer crashed'));
  await Promise.all([cdp.send('Runtime.enable'), cdp.send('Page.enable'), cdp.send('Inspector.enable')]);
  // Every window behaves as if it had keyboard focus, so held keys are not dropped when another window is focused.
  await cdp.send('Emulation.setFocusEmulationEnabled', {enabled: true});
  const player = {label, name, game, cdp};
  players.push(player);
  return player;
}

async function boot(p) {
  const state = await waitForBoot(p.cdp, p.game, BOOT_TIMEOUT_MS);
  if (state.failed) throw Error(`${p.label} failed to start: ${state.error || 'startupFailed set'}`);
  if (!state.ready) throw Error(`${p.label} not ready after ${BOOT_TIMEOUT_MS / 1000} s`);
  // A fresh character asks for a name first; answer it like a player would.
  if (await p.cdp.evaluate('playerNamePromptOpen')) {
    await clickElement(p, `document.querySelector('form[role=dialog] input')`, 'name box');
    await p.cdp.send('Input.insertText', {text: p.name});
    await press(p, 'Enter');
    await waitFor(p, 'name prompt did not close', '!playerNamePromptOpen');
  }
  // A fresh character has no save to start muted from; mute it now (saved, so reloads stay quiet).
  await p.cdp.evaluate('if (musicVolume !== 0) { setMusicVolume(0); saveProgress(); }');
  // The Party panel's code is loaded with import() and can arrive after the boot flag.
  const end = Date.now() + STEP_TIMEOUT_MS;
  while (!(await p.cdp.evaluate('!!window.slayerParty'))) {
    if (Date.now() > end) throw Error(`${p.label}: the party module did not load (party panel says: "${await p.cdp.evaluate(`document.getElementById('partyStatus').textContent`)}")`);
    await sleep(100);
  }
}

// ---------- real input: everything a player does goes through Input.* events ----------

// Reading game state is fine (to wait and to assert); changing it is not. A bug in the
// portal, the party panel or targeting must fail the test, not be stepped around.

async function rightClickAt(p, x, y) {
  await p.cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
  await p.cdp.send('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'right', buttons: 2, clickCount: 1});
  await p.cdp.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'right', buttons: 0, clickCount: 1});
}

const KEYS = {KeyA: ['a', 65], KeyD: ['d', 68], KeyE: ['e', 69], Escape: ['Escape', 27], Enter: ['Enter', 13, '\r']};
async function key(p, type, code) {
  const [k, vk, text] = KEYS[code];
  const down = type === 'down';
  await p.cdp.send('Input.dispatchKeyEvent', {type: down ? (text ? 'keyDown' : 'rawKeyDown') : 'keyUp', code, key: k, windowsVirtualKeyCode: vk, ...(down && text ? {text} : {})});
}
async function press(p, code) { await key(p, 'down', code); await key(p, 'up', code); }

async function clickAt(p, x, y) {
  await p.cdp.send('Input.dispatchMouseEvent', {type: 'mouseMoved', x, y});
  await p.cdp.send('Input.dispatchMouseEvent', {type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1});
  await p.cdp.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1});
}

// Clicks the middle of an element, as long as it is on screen and nothing covers it.
async function clickElement(p, expr, what) {
  const at = await p.cdp.evaluate(`(() => {
    const el = ${expr};
    if (!el) return 'missing';
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return 'not visible';
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return 'off screen';
    const top = document.elementFromPoint(x, y);
    if (top !== el && !el.contains(top)) return 'covered by ' + (top?.id || top?.tagName);
    return [x, y];
  })()`);
  if (!Array.isArray(at)) throw Error(`${p.label}: cannot click the ${what}: ${at}`);
  await clickAt(p, at[0], at[1]);
}

async function waitFor(p, what, expr, timeoutMs = STEP_TIMEOUT_MS) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await p.cdp.evaluate(expr) === true) return;
    await sleep(100);
  }
  throw Error(`${p.label}: ${what} (game says: "${await gameSays(p)}")`);
}
const gameSays = p => p.cdp.evaluate(`[clock < noticeUntil ? notice : '', portalWindow.hidden ? '' : portalStatus.textContent, document.getElementById('partyStatus').textContent, '[biome ' + currentBiome + ' x ' + Math.round(x) + ' y ' + Math.round(y) + ' act ' + act + ' nearPortal ' + nearPortal() + ' focus ' + (document.activeElement?.id || document.activeElement?.tagName) + ' open ' + [...document.querySelectorAll('body > div[id], body > section[id]')].filter(el => !el.hidden && getComputedStyle(el).display !== 'none' && el.offsetWidth > 200 && el.offsetHeight > 150).map(el => el.id).join(',') + ' role ' + window.slayerParty?.diagnostics?.().role + ']'].filter(Boolean).join(' | ')`);

// Holds A or D until the player stands within `rangeExpr` of the world x that `targetExpr` gives.
async function walkTo(p, what, targetExpr, rangeExpr, timeoutMs = STEP_TIMEOUT_MS) {
  const end = Date.now() + timeoutMs;
  let held = null;
  try {
    while (Date.now() < end) {
      const s = await p.cdp.evaluate(`(() => { const t = ${targetExpr}; return t === null ? null : {x, t, r: ${rangeExpr}}; })()`);
      if (s === null) throw Error(`${p.label}: nothing to walk to (${what})`);
      if (Math.abs(s.t - s.x) <= s.r) return;
      const want = s.t > s.x ? 'KeyD' : 'KeyA';
      if (held !== want) {
        if (held) await key(p, 'up', held);
        await key(p, 'down', want);
        held = want;
      }
      await sleep(30);
    }
    throw Error(`${p.label}: could not walk to ${what} (game says: "${await gameSays(p)}")`);
  } finally {
    if (held) await key(p, 'up', held);
  }
}

// ---------- the party, driven through the Party panel ----------

const panel = `({
  online: !document.getElementById('partyOnline').hidden,
  code: document.getElementById('partyCode').textContent,
  members: document.getElementById('partyMembers').querySelectorAll('span').length,
  status: document.getElementById('partyStatus').textContent,
})`;

async function until(p, what, test, timeoutMs = STEP_TIMEOUT_MS) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await p.cdp.evaluate(panel);
    if (test(last)) return last;
    await sleep(100);
  }
  throw Error(`${p.label}: ${what} (party panel says: "${last?.status}")`);
}

async function formParty() {
  const started = Date.now();
  const [host, ...guests] = players;
  await clickElement(host, `document.getElementById('partyHost')`, 'Host button');
  const {code} = await until(host, 'party was not created', s => s.online && /^[A-Z0-9]{6}$/.test(s.code));
  await Promise.all(guests.map(async g => {
    await clickElement(g, `document.getElementById('partyCodeInput')`, 'room code box');
    await g.cdp.send('Input.insertText', {text: code});
    await clickElement(g, `document.getElementById('partyJoin')`, 'Join button');
    await until(g, 'could not join', s => s.online);
  }));
  await Promise.all(players.map(p => until(p, `roster never showed all ${players.length} players`, s => s.members === players.length)));
  return {code, ms: Date.now() - started};
}

// Position updates go over the unreliable 'fast' channel, guests' via the host.
async function checkPositions() {
  await Promise.all(players.map(async p => {
    const want = players.filter(o => o !== p).map(o => o.name).sort();
    const end = Date.now() + STEP_TIMEOUT_MS;
    let seen = [];
    while (Date.now() < end) {
      seen = (await p.cdp.evaluate('window.slayerParty.remoteSeen()')).sort();
      if (want.every(n => seen.includes(n))) return;
      await sleep(100);
    }
    throw Error(`${p.label}: no position updates from ${want.filter(n => !seen.includes(n)).join(', ')}`);
  }));
}

// The host walks to the Nexus portal, presses E and picks the hunt in the portal menu, which
// turns the room into an instance. The guests walk to the portal and press E to join it.
// Then the players fight the goblins (see fight()).
const INSTANCE = {biome: 1, target: 'Goblin'}; // level 1: any character can enter

async function enterPortal(p) {
  await walkTo(p, 'the Nexus portal', 'HUB_PORTAL_X', '40');
  await press(p, 'KeyE');
}

// The host picks `inst` in the portal menu; every guest presses E at the portal to join it.
async function enterInstance(inst) {
  const [host, ...guests] = players;
  const inside = `currentBiome === ${inst.biome} && huntTarget === ${JSON.stringify(inst.target)}`;
  await enterPortal(host);
  await waitFor(host, 'E at the portal did not open the portal menu', '!portalWindow.hidden');
  await clickElement(host, `portalGrid.children[${inst.biome - 1}]`, 'biome tile');
  await waitFor(host, 'the biome tile did not open its hunt list', '!portalConfirm.hidden');
  const tile = `[...document.querySelectorAll('#portalHunt .monsterTile')].find(b => b.querySelector('strong')?.textContent === ${JSON.stringify(inst.target)})`;
  // The destination's artwork loads on demand; until then the menu says so and the player clicks again.
  const end = Date.now() + STEP_TIMEOUT_MS;
  while (!(await host.cdp.evaluate(inside))) {
    if (Date.now() > end) throw Error(`${host.label}: picking ${inst.target} in the portal did not start the hunt (game says: "${await gameSays(host)}")`);
    if (await host.cdp.evaluate('!portalWindow.hidden')) await clickElement(host, tile, `${inst.target} tile`);
    await sleep(300);
  }
  await Promise.all(guests.map(async g => {
    const end = Date.now() + STEP_TIMEOUT_MS;
    while (!(await g.cdp.evaluate(inside))) {
      if (Date.now() > end) throw Error(`${g.label}: E at the portal did not join the host's instance (game says: "${await gameSays(g)}")`);
      await enterPortal(g); // says "Waiting for the party host…" until the host's destination arrives
      await sleep(400);
    }
  }));
}

async function checkInstance() {
  await enterInstance(INSTANCE);
  return fight();
}

// ---------- Nex dash scenario (--nex) ----------

const NEX = {biome: 6, target: 'Nex'};
// Test cheats, per window: god mode for the player, and Nex can't take damage. Her hp always reads
// as her max and ignores writes, so no hit (local, or a party member's applied by the owner) can
// lower it: she never leaves phase 0 (Smoke) and keeps doing the dash.
const NEX_CHEATS = `(() => {
  clearInterval(window.__nexTest);
  window.__nexTest = setInterval(() => {
    if (hp > 0) hp = maxHP();
    for (const e of enemies) {
      if (!isNex(e) || Object.getOwnPropertyDescriptor(e, 'hp')?.get) continue;
      Object.defineProperty(e, 'hp', {get() { return this.max; }, set() {}, enumerable: true, configurable: true});
    }
  }, 100);
})()`;

async function nexScenario() {
  await Promise.all(players.map(p => p.cdp.evaluate(NEX_CHEATS)));
  await enterInstance(NEX);
  await Promise.all(players.map(p => walkTo(p, 'Nex', '(enemies.find(isNex)?.x ?? null)', '220')));
  const owner = [];
  for (const p of players) if ((await p.cdp.evaluate('window.slayerParty.diagnostics().owner')) === 'local') owner.push(p.label);
  console.log(`Nex fight running. ${owner.join(', ') || 'Nobody'} runs Nex; the other window draws her from the owner's snapshots.`);
  console.log('Watch for "There is... NO ESCAPE!": Nex flashes for 2 s, then dashes across the arena.');
}

// Goblins notice a player who steps into their aggro zone and walk up to them; clicking a goblin
// in reach attacks it (clicking does not walk the player over). Damage counts once the
// encounter's owner has credited it, so a guest's hit counts only if it reached the owner.
const FIGHT_MS = 15_000;

async function credited() {
  const all = {};
  for (const p of players) for (const [name, d] of Object.entries(await p.cdp.evaluate('window.slayerParty.arenaCredit()'))) all[name] = (all[name] || 0) + d;
  return all;
}

// Stands at world x `spot` for FIGHT_MS, clicking whichever goblin is in reach.
async function fightAt(p, spot) {
  await walkTo(p, 'the aggro zone', String(spot), '15');
  const inReach = `enemies.filter(e => e.hp > 0 && Math.abs(e.x - x) <= targetRange(e)).sort((a, b) => Math.abs(a.x - x) - Math.abs(b.x - x))[0]`;
  const end = Date.now() + FIGHT_MS;
  while (Date.now() < end) {
    if (await p.cdp.evaluate('!lootWindow.hidden')) { await press(p, 'Escape'); continue; }
    // A click picks the goblin nearest the click's x position on the canvas.
    const at = await p.cdp.evaluate(`(() => { const t = ${inReach}; if (!t) return null; const r = c.getBoundingClientRect(); return [r.left + t.x * r.width / WORLD_WIDTH, r.top + (floor - 60) * r.height / WORLD_HEIGHT]; })()`);
    if (at) await clickAt(p, at[0], at[1]);
    await sleep(250);
  }
}

// Stands at world x `spot` without attacking until a goblin swings at this player, or
// FIGHT_MS passes. Not attacking matters: a strong copied character (a scythe reaches
// 220 px) kills every goblin on its way in, before it is close enough to swing.
async function awaitAggro(p, spot) {
  await walkTo(p, 'the aggro zone', String(spot), '15');
  const before = await p.cdp.evaluate('window.slayerParty.attacksOnMe()');
  const seen = [];
  const end = Date.now() + FIGHT_MS;
  while (Date.now() < end) {
    if (await p.cdp.evaluate('window.slayerParty.attacksOnMe()') > before) return;
    seen.push(await p.cdp.evaluate(`(() => { const eng = engagedEnemies(); return Math.round(clock) + 's x' + Math.round(x) + ' [' + enemies.filter(e => e.hp > 0).map(e => Math.round(e.x) + (eng.includes(e) ? 'E' : '') + (e.hitAt > 0 ? 'S' : '')).join(' ') + ']'; })()`));
    await sleep(500);
  }
  throw Error(`${p.label}: no goblin attacked them in ${FIGHT_MS / 1000} s alone (owner ${await p.cdp.evaluate('window.slayerParty.raidOwner()')}; goblins, E = engaged, S = swinging: ${seen.filter((_, i) => i % 4 === 0).join(', ')})`);
}

// 1. Each player alone steps into the aggro zone (everyone else in the safe zone): a goblin
//    must attack them, not just the encounter owner. Then they fight for 15 s and walk back.
// 2. All three at once, spread out, for 15 s. Every player must have damage credited in both.
async function fight() {
  const safeX = await players[0].cdp.evaluate('safeX');
  for (const p of players) {
    const before = await credited();
    await awaitAggro(p, safeX + 60);
    await fightAt(p, safeX + 60);
    await walkTo(p, 'back into the safe zone', String(safeX - 80), '15');
    const after = await credited();
    if (!((after[p.name] || 0) > (before[p.name] || 0))) throw Error(`${p.label}: no damage credited in 15 s alone (game says: "${await gameSays(p)}")`);
  }
  const solo = await credited();
  await Promise.all(players.map((p, i) => fightAt(p, safeX + 60 + i * 150)));
  const together = await credited();
  const idle = players.filter(p => !((together[p.name] || 0) > (solo[p.name] || 0)));
  if (idle.length) throw Error(`no damage credited for ${idle.map(p => p.label).join(', ')} in 15 s together: ${JSON.stringify(together)}`);
  return together;
}

// The leader leaving passes leadership to the earliest-joined member: the party and the instance
// carry on, and someone left in the instance takes over moving its monsters.
async function checkLeaderLeaves() {
  const [leader, ...rest] = players;
  await clickElement(leader, `document.getElementById('partyLeave')`, 'Leave button');
  await until(leader, 'leader did not leave', s => !s.online && s.status === 'You left the party.', 5_000);
  await Promise.all(rest.map(p => until(p, 'was not told who leads now', s => s.online && s.members === rest.length && /^(You are|.+ is) now the party leader\.$/.test(s.status), 5_000)));
  const end = Date.now() + 5_000;
  let diag = [];
  while (Date.now() < end) {
    diag = await Promise.all(rest.map(p => p.cdp.evaluate('window.slayerParty.diagnostics()')));
    if (diag.filter(d => d.role === 'leader').length === 1 && diag.filter(d => d.owner === 'local').length === 1) return;
    await sleep(100);
  }
  throw Error(`after the leader left, want exactly one new leader and one monster owner, got ${JSON.stringify(rest.map((p, i) => ({player: p.label, role: diag[i]?.role, owner: diag[i]?.owner})))}`);
}

// ---------- trade check (--trade) ----------

// Copies of the real save, edited before launch: both in the Hub a little apart, P1 holding only
// the item and P2 holding nothing, so the trade has room and the result is unambiguous.
const TRADE_ITEM = 'Armadyl godsword';
const hubAt = x => ({biome: 0, x, dir: 1, hunt: null});
const TRADE_SEEDS = [
  save => Object.assign(save, {inventory: [TRADE_ITEM], inventoryPositions: [0], counts: {}, location: hubAt(760)}),
  save => Object.assign(save, {inventory: [], inventoryPositions: [], counts: {}, location: hubAt(900)}),
];
const bagCount = (p, n) => p.cdp.evaluate(`inventoryItems.filter(v => v === ${JSON.stringify(n)}).length`);
const savedCount = (p, n) => JSON.parse(fs.readFileSync(path.join(p.game.dataDir, 'saves', 'character.json'), 'utf8')).inventory.filter(v => v === n).length;
const tradeTile = (scope, n) => `[...document.querySelectorAll(${JSON.stringify(scope + ' .tradeTile:not(.empty)')})].find(b => b.title.startsWith(${JSON.stringify(n + ' ×')}))`;
const acceptReady = `(() => { const b = document.querySelector('.tradeBtn.accept'); return !!b && !b.disabled; })()`;

async function checkTrade() {
  const [a, b] = players;
  const item = JSON.stringify(TRADE_ITEM);
  if (!(await a.cdp.evaluate(`Object.hasOwn(equipmentCatalog, ${item}) && !slayerGear[${item}]?.stackable`))) throw Error(`${TRADE_ITEM} is no longer a plain equipment item; pick another TRADE_ITEM`);
  await Promise.all(players.map(p => waitFor(p, 'not standing in the Hub', 'currentBiome === 0 && hp > 0')));
  const start = {p1: await bagCount(a, TRADE_ITEM), p2: await bagCount(b, TRADE_ITEM), p2Bag: await b.cdp.evaluate('inventoryItems.length')};
  if (start.p1 !== 1 || start.p2 !== 0 || start.p2Bag !== 0) throw Error(`seeded bags are wrong: ${JSON.stringify(start)}`);

  // P1 right-clicks P2's figure and picks "Trade with Player 2". P2 stands still, so P1 draws them
  // where P2's own window has them; the click maps world to screen the way trading.js maps it back.
  const [bx, by] = await b.cdp.evaluate('[x, y]');
  const at = await a.cdp.evaluate(`(() => { const r = c.getBoundingClientRect(); return [r.left + ${bx} * r.width / c.width, r.top + (floor - ${by} - 100) * r.height / c.height]; })()`);
  await rightClickAt(a, at[0], at[1]);
  await waitFor(a, 'right-clicking P2 did not open the trade menu', `!!document.querySelector('.tradeMenu')`);
  await clickElement(a, `[...document.querySelectorAll('.tradeMenu button')].find(x => x.textContent === ${JSON.stringify('Trade with ' + b.name)})`, 'Trade with button');

  // P2 clicks the request line in the chat.
  const request = `document.querySelector('#sessionHistory .tradeRequest[role=button]')`;
  await waitFor(b, 'no trade request arrived in the chat', `!!${request}`);
  await clickElement(b, request, 'trade request line');
  await Promise.all(players.map(p => waitFor(p, 'the trade window did not open', `!!document.querySelector('.tradeOverlay .tradePanel')`)));

  // P1 left-clicks the item in their inventory grid (offer 1); P2 must see it in P1's offer.
  await clickElement(a, tradeTile('.tradeInventory', TRADE_ITEM), `${TRADE_ITEM} in the trade inventory`);
  await waitFor(a, 'the offer did not come back from the room', `!!(${tradeTile('.tradeColumn:first-child', TRADE_ITEM)}) && ${acceptReady}`);
  await waitFor(b, `P1's offer never showed the ${TRADE_ITEM}`, `!!(${tradeTile('.tradeColumn:last-child', TRADE_ITEM)}) && ${acceptReady}`);

  for (const p of players) await clickElement(p, `document.querySelector('.tradeBtn.accept')`, 'Accept button');
  const done = `!document.querySelector('.tradeOverlay') && [...sessionHistory.children].some(l => l.textContent.startsWith('Trade completed with '))`;
  await Promise.all(players.map(p => waitFor(p, 'the trade did not complete', done)));

  const after = {p1: await bagCount(a, TRADE_ITEM), p2: await bagCount(b, TRADE_ITEM), p1Saved: savedCount(a, TRADE_ITEM), p2Saved: savedCount(b, TRADE_ITEM)};
  if (after.p1 !== 0 || after.p2 !== 1 || after.p1Saved !== 0 || after.p2Saved !== 1) throw Error(`the ${TRADE_ITEM} did not move from P1 to P2: ${JSON.stringify(after)}`);
}

// ---------- run ----------

async function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  await Promise.all(players.map(p => p.game.stop()));
  for (const p of players) for (const [kind, detail] of sessionProblems(p.game.dataDir)) fail(p.label, `[${kind}] ${detail}`);
  signaling?.stop();
  if (!opts.check) process.exit(code);
  for (const p of players) p.game.removeProfile();
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  if (failures.length) {
    console.error(`PARTY TEST FAILED (${secs} s), ${failures.length} problem(s):\n` + failures.map(f => '  ' + f).join('\n'));
    process.exit(1);
  }
  if (opts.trade) {
    console.log(`Trade test passed (${secs} s): Player 1 traded one ${TRADE_ITEM} to Player 2 through the trade window; it left P1's bag and arrived in P2's, in game and in both saves on disk.`);
    process.exit(0);
  }
  console.log(`Party test passed (${secs} s): ${count} players formed a party, saw each other move, entered the host's ${INSTANCE.target} instance and all landed hits (credited damage: ${Object.entries(fightDamage).map(([n, d]) => `${n} ${d}`).join(', ')}), and the leader leaving passed leadership and the instance on.`);
  process.exit(0);
}

async function reloadAll() {
  console.log('Reloading every window…');
  await Promise.all(players.map(p => p.cdp.send('Page.reload', {ignoreCache: true})));
  await sleep(500); // let the old page go before polling for the new one's boot flag
  await Promise.all(players.map(boot));
  const {code, ms} = await formParty();
  console.log(`Party re-formed: code ${code}, ${(ms / 1000).toFixed(1)} s.`);
  if (opts.nex) await nexScenario();
}

function listenForKeys() {
  if (!process.stdin.isTTY) return;
  process.stdin.setRawMode(true);
  process.stdin.resume();
  let busy = false;
  process.stdin.on('data', async key => {
    const k = key.toString();
    if (k === 'q' || k === '\u0003') return shutdown(0);
    if (k !== 'r' || busy) return;
    busy = true;
    try { await reloadAll(); }
    catch (e) { console.error(e.message); }
    busy = false;
  });
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => shutdown(0));
const started = Date.now();
let fightDamage = {};
try {
  signaling = await startSignaling();
  console.log(`Signaling: ${signaling.url}${opts.remote ? ' (deployed)' : ' (local wrangler dev)'}`);
  await Promise.all(Array.from({length: count}, (_, i) => startPlayer(i)));
  players.sort((a, b) => a.label.localeCompare(b.label));
  await Promise.all(players.map(boot));
  const {code, ms} = await formParty();
  if (opts.trade) {
    await checkPositions();
    await checkTrade();
  } else if (opts.check) {
    await checkPositions();
    fightDamage = await checkInstance();
    await checkLeaderLeaves();
  } else {
    console.log(`Party ready: code ${code}, ${count} players, formed in ${(ms / 1000).toFixed(1)} s (${((Date.now() - started) / 1000).toFixed(1)} s from start).`);
    if (opts.nex) await nexScenario();
    console.log(process.stdin.isTTY ? 'Keys: r = reload all windows and re-form the party, q = quit.' : 'Stop with Ctrl+C.');
    listenForKeys();
  }
} catch (e) {
  fail('harness', e.message);
  await shutdown(1);
}
if (opts.check) await shutdown(0);
