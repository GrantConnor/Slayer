// Party test bed: starts a local signaling server and several game windows on this PC,
// then hosts and joins a party on its own, the way players would (through the Party panel).
//
//   npm run party                  windows stay open for hand testing
//                                  keys: r = reload every window and re-form the party, q = quit
//   npm run test:party             checks the party forms, position updates flow and the
//                                  host leaving ends it for everyone; exits 0 or 1
//
// Options: --players N (2-4, default 2)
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
}});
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
  // No TURN secrets in the environment: the local server hands out STUN only, which a same-PC link never needs.
  const env = {...process.env};
  delete env.TURN_USERNAME; delete env.TURN_CREDENTIAL;
  const child = spawn(process.execPath, [wrangler, 'dev', '--port', String(port), '--ip', '127.0.0.1', '--log-level', 'warn'], {
    cwd: path.join(root, 'signaling'), env, stdio: ['ignore', 'pipe', 'pipe'],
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
    // Any HTTP answer means the Worker is up (a GET on /rooms is refused with 404 or 405).
    if (await fetch(url + '/rooms').then(() => true, () => false)) return {url, stop};
    await sleep(250);
  }
  stop();
  throw Error(`local signaling server did not start within 60 s:\n${output.trim()}`);
}

// ---------- game windows ----------

// Writes the profile's save before the game starts, so the name survives reloads.
function prepareProfile(profile, name) {
  const dataDir = path.join(appData, 'Slayer Hub-profile-' + profile);
  fs.rmSync(dataDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
  if (opts.fresh || !fs.existsSync(realSave)) return;
  const save = JSON.parse(fs.readFileSync(realSave, 'utf8'));
  save.playerName = name;
  save.musicVolume = 0; // several windows playing music at once is just noise
  fs.mkdirSync(path.join(dataDir, 'saves'), {recursive: true});
  fs.writeFileSync(path.join(dataDir, 'saves', 'character.json'), JSON.stringify(save, null, 2));
}

async function startPlayer(i) {
  const label = i === 0 ? 'P1 host' : `P${i + 1}`;
  const name = `Player ${i + 1}`;
  const profile = `party${i + 1}`;
  prepareProfile(profile, name);
  const game = launchGame(profile, {
    keep: true,
    env: {SLAYER_SIGNALING_URL: signaling.url},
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
    await p.cdp.evaluate(`(() => { const f = document.querySelector('form[role=dialog]'); f.querySelector('input').value = ${JSON.stringify(p.name)}; f.requestSubmit(); })()`);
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

// Side by side for two players, a 2x2 grid for three or four.
async function tile() {
  const [w, h, left, top] = await players[0].cdp.evaluate('[screen.availWidth, screen.availHeight, screen.availLeft, screen.availTop]');
  const cols = 2, rows = players.length > 2 ? 2 : 1;
  await Promise.all(players.map(async (p, i) => {
    const {windowId} = await p.cdp.send('Browser.getWindowForTarget');
    await p.cdp.send('Browser.setWindowBounds', {windowId, bounds: {windowState: 'normal'}});
    await p.cdp.send('Browser.setWindowBounds', {windowId, bounds: {
      left: left + (i % cols) * Math.floor(w / cols), top: top + Math.floor(i / cols) * Math.floor(h / rows),
      width: Math.floor(w / cols), height: Math.floor(h / rows),
    }});
  }));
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
  await host.cdp.evaluate(`document.getElementById('partyHost').click()`);
  const {code} = await until(host, 'party was not created', s => s.online && /^[A-Z0-9]{6}$/.test(s.code));
  await Promise.all(guests.map(async g => {
    await g.cdp.evaluate(`(() => { document.getElementById('partyCodeInput').value = ${JSON.stringify(code)}; document.getElementById('partyJoin').click(); })()`);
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

async function checkHostLeaves() {
  const [host, ...guests] = players;
  await host.cdp.evaluate(`document.getElementById('partyLeave').click()`);
  await until(host, 'host did not leave', s => !s.online && s.status === 'You left the party.', 5_000);
  await Promise.all(guests.map(g => until(g, 'guest was not told the party ended', s => !s.online && s.status === 'The host left — party ended.', 5_000)));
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
  console.log(`Party test passed (${secs} s): ${count} players formed a party, saw each other move, and the host leaving ended it for everyone.`);
  process.exit(0);
}

async function reloadAll() {
  console.log('Reloading every window…');
  await Promise.all(players.map(p => p.cdp.send('Page.reload', {ignoreCache: true})));
  await sleep(500); // let the old page go before polling for the new one's boot flag
  await Promise.all(players.map(boot));
  const {code, ms} = await formParty();
  console.log(`Party re-formed: code ${code}, ${(ms / 1000).toFixed(1)} s.`);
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
try {
  signaling = await startSignaling();
  console.log(`Signaling: ${signaling.url}${opts.remote ? ' (deployed)' : ' (local wrangler dev)'}`);
  await Promise.all(Array.from({length: count}, (_, i) => startPlayer(i)));
  players.sort((a, b) => a.label.localeCompare(b.label));
  await Promise.all(players.map(boot));
  if (!opts.check) await tile();
  const {code, ms} = await formParty();
  if (opts.check) {
    await checkPositions();
    await checkHostLeaves();
  } else {
    console.log(`Party ready: code ${code}, ${count} players, formed in ${(ms / 1000).toFixed(1)} s (${((Date.now() - started) / 1000).toFixed(1)} s from start).`);
    console.log(process.stdin.isTTY ? 'Keys: r = reload all windows and re-form the party, q = quit.' : 'Stop with Ctrl+C.');
    listenForKeys();
  }
} catch (e) {
  fail('harness', e.message);
  await shutdown(1);
}
if (opts.check) await shutdown(0);
