// Launch test: starts the real game with a throwaway profile and fails on any
// startup error, uncaught exception, console.error, failed file load, dialog or
// renderer crash. Run with `npm run test:launch`. No dependencies beyond Electron.
import {spawn, execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electron = createRequire(import.meta.url)('electron'); // path to the Electron binary
const PROFILE = 'launchtest';
const BOOT_TIMEOUT_MS = 90_000;
const SETTLE_MS = 5_000; // keep watching after boot for late module loads
const appData = process.env.APPDATA || path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Application Support' : '.config');
const dataDir = path.join(appData, 'Slayer Hub-profile-' + PROFILE);

const failures = [];
const fail = (kind, detail) => { failures.push(`[${kind}] ${detail}`); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

fs.rmSync(dataDir, {recursive: true, force: true});
const child = spawn(electron, ['.', '--remote-debugging-port=0'], {
  cwd: root,
  env: {...process.env, SLAYER_PROFILE: PROFILE, ELECTRON_ENABLE_LOGGING: '1'},
  stdio: ['ignore', 'ignore', 'pipe'],
});
let exited = false, stopping = false;
child.on('exit', code => { exited = true; if (!stopping) fail('electron exited', 'code ' + code); });

function stop() {
  stopping = true;
  if (!exited && child.pid) {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {stdio: 'ignore'});
    else child.kill('SIGKILL');
  }
}

async function debuggerPort() {
  let buf = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Electron did not open a DevTools port within 30 s')), 30_000);
    child.stderr.on('data', d => {
      buf += d;
      const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(buf);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    child.on('exit', () => reject(Error('Electron exited before opening a DevTools port')));
  });
}

async function gameTarget(port) {
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const list = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json());
    const page = list.find(t => t.type === 'page' && t.url.startsWith('slayer://game/'));
    if (page) return page.webSocketDebuggerUrl;
    await sleep(100);
  }
  throw Error('Game page never appeared');
}

function connect(url) {
  const ws = new WebSocket(url);
  let id = 0;
  const pending = new Map(), handlers = new Map();
  ws.onmessage = ({data}) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const {resolve, reject} = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(Error(msg.error.message)) : resolve(msg.result);
    } else if (msg.method) handlers.get(msg.method)?.(msg.params);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, {resolve, reject});
    ws.send(JSON.stringify({id, method, params}));
  });
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve({send, on: (m, fn) => handlers.set(m, fn)});
    ws.onerror = () => reject(Error('Could not connect to the game page'));
  });
}

const describe = a => a.value !== undefined ? String(a.value) : a.description ?? a.type;

async function run() {
  const cdp = await connect(await gameTarget(await debuggerPort()));
  cdp.on('Runtime.exceptionThrown', ({exceptionDetails: e}) =>
    fail('uncaught', e.exception?.description || e.text));
  cdp.on('Runtime.consoleAPICalled', ({type, args}) => {
    if (type === 'error') fail('console.error', args.map(describe).join(' '));
  });
  cdp.on('Page.javascriptDialogOpening', ({type, message}) => {
    fail('dialog', `${type}: ${message}`);
    cdp.send('Page.handleJavaScriptDialog', {accept: true});
  });
  cdp.on('Inspector.targetCrashed', () => fail('crash', 'renderer crashed'));
  // Runtime.enable replays exceptions and console messages from before we attached.
  await Promise.all([cdp.send('Runtime.enable'), cdp.send('Page.enable'), cdp.send('Inspector.enable')]);

  const evaluate = async expression => (await cdp.send('Runtime.evaluate', {expression, returnByValue: true})).result.value;
  const end = Date.now() + BOOT_TIMEOUT_MS;
  let state;
  while (Date.now() < end && !exited) {
    state = await evaluate('({ready: window.gameBootReady === true, failed: window.startupFailed === true, error: document.getElementById("startupError")?.textContent || ""})');
    if (state?.ready || state?.failed) break;
    await sleep(250);
  }
  if (state?.failed) fail('startup', state.error || 'startupFailed set');
  else if (!state?.ready) fail('timeout', `game not ready after ${BOOT_TIMEOUT_MS / 1000} s`);
  else await sleep(SETTLE_MS);

}

// main.js logs files the game could not load and renderer crashes to session.log;
// JavaScript errors also land there but are already reported above.
function mainProcessProblems() {
  const log = path.join(dataDir, 'logs', 'session.log');
  if (!fs.existsSync(log)) return;
  for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
    const m = /^\S+ \[(file|renderer crashed)\] (.*)$/.exec(line);
    if (m) fail(m[1], m[2]);
  }
}

const started = Date.now();
try { await run(); }
catch (e) { fail('harness', e.message); }
finally {
  stop();
  await sleep(500); // let Windows release the profile folder
  mainProcessProblems();
  fs.rmSync(dataDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
}

const secs = ((Date.now() - started) / 1000).toFixed(1);
if (failures.length) {
  console.error(`LAUNCH TEST FAILED (${secs} s), ${failures.length} problem(s):\n` + failures.map(f => '  ' + f).join('\n'));
  process.exit(1);
}
console.log(`Launch test passed (${secs} s).`);
