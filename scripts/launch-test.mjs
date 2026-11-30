// Launch test: starts the real game with a throwaway profile and fails on any
// startup error, uncaught exception, console.error, failed file load, dialog or
// renderer crash. Run with `npm run test:launch`. No dependencies beyond Electron.
import fs from 'node:fs';
import path from 'node:path';
import {launchGame, waitForBoot, sleep} from './lib/game.mjs';

const BOOT_TIMEOUT_MS = 90_000;
const SETTLE_MS = 5_000; // keep watching after boot for late module loads

const failures = [];
const fail = (kind, detail) => { failures.push(`[${kind}] ${detail}`); };
const describe = a => a.value !== undefined ? String(a.value) : a.description ?? a.type;
const game = launchGame('launchtest', {onExit: code => fail('electron exited', 'code ' + code)});

async function run() {
  const cdp = await game.connect();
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

  const state = await waitForBoot(cdp, game, BOOT_TIMEOUT_MS);
  if (state.failed) fail('startup', state.error || 'startupFailed set');
  else if (!state.ready) fail('timeout', `game not ready after ${BOOT_TIMEOUT_MS / 1000} s`);
  else {
    await sleep(SETTLE_MS);
    await checkSaves(cdp);
  }
}

// Both save paths must reach disk: the blocking one (name prompt) and the
// background one every other save uses.
async function checkSaves(cdp) {
  const saved = () => JSON.parse(fs.readFileSync(path.join(game.dataDir, 'saves', 'character.json'), 'utf8')).playerName;
  await cdp.evaluate(`(() => { const f = document.querySelector('form[role=dialog]'); f.querySelector('input').value = 'Launch'; f.requestSubmit(); })()`);
  if (await cdp.evaluate('playerNamePromptOpen')) return fail('save', 'name prompt did not close');
  if (saved() !== 'Launch') return fail('save', 'blocking save did not write the name');
  await cdp.evaluate(`new Promise((resolve, reject) => { playerName = 'Launch2'; saveProgress(); saveProgress();
    const end = performance.now() + 5000;
    (function wait() { if (!saveInFlight) resolve(); else if (performance.now() > end) reject(Error('save still in flight after 5 s')); else setTimeout(wait, 20); })(); })`);
  if (saved() !== 'Launch2') fail('save', 'background save did not write the name');
}

// main.js logs files the game could not load and renderer crashes to session.log;
// JavaScript errors also land there but are already reported above.
function mainProcessProblems() {
  const log = path.join(game.dataDir, 'logs', 'session.log');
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
  await game.stop();
  mainProcessProblems();
  game.removeProfile();
}

const secs = ((Date.now() - started) / 1000).toFixed(1);
if (failures.length) {
  console.error(`LAUNCH TEST FAILED (${secs} s), ${failures.length} problem(s):\n` + failures.map(f => '  ' + f).join('\n'));
  process.exit(1);
}
console.log(`Launch test passed (${secs} s).`);
