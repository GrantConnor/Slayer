// Starts the real game under a throwaway profile and connects to its page over
// the Chrome DevTools Protocol. Shared by the launch test and the perf script.
import {spawn, execFileSync} from 'node:child_process';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const electron = createRequire(import.meta.url)('electron'); // path to the Electron binary
const appData = process.env.APPDATA || path.join(os.homedir(), process.platform === 'darwin' ? 'Library/Application Support' : '.config');
export const sleep = ms => new Promise(r => setTimeout(r, ms));

// The player's real save, for runs that should look like a real character. Only ever read.
export const realSave = path.join(appData, 'Slayer Hub', 'saves', 'character.json');

// onExit(code) fires only if Electron exits before stop() is called.
// seedSave: a character.json to copy into the throwaway profile before start.
// keep: reuse the profile left by an earlier launch (its GPU shader and code caches), no wipe or seed.
// env: extra environment variables for the game process.
export function launchGame(profile, {onExit, seedSave, keep = false, env = {}} = {}) {
  const dataDir = path.join(appData, 'Slayer Hub-profile-' + profile);
  if (!keep) fs.rmSync(dataDir, {recursive: true, force: true});
  if (seedSave && !keep) {
    fs.mkdirSync(path.join(dataDir, 'saves'), {recursive: true});
    fs.copyFileSync(seedSave, path.join(dataDir, 'saves', 'character.json'));
  }
  const child = spawn(electron, ['.', '--remote-debugging-port=0'], {
    cwd: root,
    env: {...process.env, ...env, SLAYER_PROFILE: profile, ELECTRON_ENABLE_LOGGING: '1'},
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let exited = false, stopping = false;
  child.on('exit', code => { exited = true; if (!stopping) onExit?.(code); });

  const debuggerPort = new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(Error('Electron did not open a DevTools port within 30 s')), 30_000);
    child.stderr.on('data', d => {
      buf += d;
      const m = /DevTools listening on ws:\/\/[^:]+:(\d+)\//.exec(buf);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    child.on('exit', () => reject(Error('Electron exited before opening a DevTools port')));
  });

  return {
    dataDir,
    get exited() { return exited; },
    async connect() { return connect(await gameTarget(await debuggerPort)); },
    async stop() {
      stopping = true;
      if (!exited && child.pid) {
        if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {stdio: 'ignore'});
        else child.kill('SIGKILL');
      }
      await sleep(500); // let Windows release the profile folder
    },
    removeProfile() { fs.rmSync(dataDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 200}); },
  };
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
  // Evaluates in the page's global scope, so top-level `let`s of the game are visible.
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
    if (r.exceptionDetails) throw Error('evaluate failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  };
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve({send, evaluate, on: (m, fn) => handlers.set(m, fn)});
    ws.onerror = () => reject(Error('Could not connect to the game page'));
  });
}

// Resolves with {ready, failed, error} once boot finishes or fails, or with ready=false on timeout.
export async function waitForBoot(cdp, game, timeoutMs, pollMs = 250) {
  const end = Date.now() + timeoutMs;
  let state;
  while (Date.now() < end && !game.exited) {
    state = await cdp.evaluate('({ready: window.gameBootReady === true, failed: window.startupFailed === true, error: document.getElementById("startupError")?.textContent || ""})');
    if (state?.ready || state?.failed) return state;
    await sleep(pollMs);
  }
  return state ?? {ready: false, failed: false, error: ''};
}

// main.js logs files the game could not load and renderer crashes to session.log.
// Returns them as [kind, detail] pairs.
export function sessionProblems(dataDir) {
  const log = path.join(dataDir, 'logs', 'session.log');
  if (!fs.existsSync(log)) return [];
  const found = [];
  for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
    const m = /^\S+ \[(file|renderer crashed)\] (.*)$/.exec(line);
    if (m) found.push([m[1], m[2]]);
  }
  return found;
}
