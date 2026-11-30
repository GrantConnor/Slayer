// Performance probe: boots the real game under a throwaway profile, plays scripted
// scenes and reports frame cost, frame pacing, long tasks, save cost and the
// hottest functions from a CPU profile, plus how long each menu takes to open.
// Run with `npm run perf [-- --seconds N] [--scene menus|hub|nex|fight] [--fresh] [--no-fx]`. By default the
// throwaway profile starts from a copy of your real save (never written); --fresh starts empty.
// Numbers vary by machine; compare runs on the same PC, before and after a change.
// --no-fx turns canvas filter and shadowBlur into no-ops, to show what those effects cost.
import fs from 'node:fs';
import {launchGame, waitForBoot, sleep, realSave} from './lib/game.mjs';

const args = process.argv.slice(2);
const SECONDS = Number(args[args.indexOf('--seconds') + 1]) || 15;
const ONLY = args.includes('--scene') ? args[args.indexOf('--scene') + 1] : null;
const TOP = 15;
const SEED = !args.includes('--fresh') && fs.existsSync(realSave) ? realSave : null;
const NO_FX = args.includes('--no-fx');

// Opens each menu three times: 'sync' is the click handler plus style and layout, 'shown' is
// until the menu is on screen (two frames later). The first open is usually the slowest.
const MENUS = `(async () => {
  const frame = () => new Promise(r => requestAnimationFrame(() => r()));
  const panels = [
    ['inventory', () => toggleInventory(true), () => toggleInventory(false)],
    ['bank', () => openBank(), () => closeBank()],
    ['stats', () => document.getElementById('equipmentStats').onclick(), () => closeStats()],
    ['collection log', () => logButton.onclick(), () => closeCollectionLog()],
    ['slayer shop', () => openSlayer(), () => closeSlayer()],
    ['blacksmith shop', () => openBlacksmithShop(), () => closeSlayer()],
    ['augmentation', () => openAugmentation(), () => closeSlayer()],
    ['portal', () => openPortal(), () => closePortal()],
  ];
  const out = [];
  for (const [name, open, close] of panels) {
    const runs = [];
    try {
      for (let i = 0; i < 3; i++) {
        await frame();
        const s = performance.now();
        open(); document.body.offsetHeight;
        const sync = performance.now() - s;
        await frame(); await frame();
        runs.push([sync, performance.now() - s]);
        close(); await frame();
      }
      out.push([name, runs]);
    } catch (e) { out.push([name, String(e)]); }
  }
  return out;
})()`;

// Injected once after boot. Wraps the game's own globals (loop, saveProgress) so the
// game code is untouched; requestAnimationFrame counts how many loop() calls fell
// into each displayed frame: 0 means the screen repeated a frame, 2+ means one was dropped.
const INSTRUMENT = `(() => {
  if (typeof loop !== 'function' || typeof saveProgress !== 'function') throw Error('game globals loop/saveProgress not found');
  const P = window.__perf = {reset() { Object.assign(P, {frames: [], gaps: [], perVsync: [], saves: [], longTasks: [], ticks: 0}); }};
  P.reset();
  let prev = 0;
  const origLoop = loop;
  window.loop = function (t) {
    const s = performance.now();
    if (prev) P.gaps.push(s - prev);
    prev = s;
    try { return origLoop(t); } finally { P.frames.push(performance.now() - s); P.ticks++; }
  };
  // Time each save request on the game's thread (the disk write itself happens in main).
  const origSave = saveProgress;
  window.saveProgress = function () {
    const s = performance.now();
    try { return origSave(); } finally { P.saves.push(performance.now() - s); }
  };
  const vsync = () => { P.perVsync.push(P.ticks); P.ticks = 0; requestAnimationFrame(vsync); };
  requestAnimationFrame(vsync);
  new PerformanceObserver(list => { for (const e of list.getEntries()) P.longTasks.push(e.duration); }).observe({type: 'longtask'});
})()`;

const COLLECT = `(() => { const P = window.__perf; const r = {frames: P.frames, gaps: P.gaps, perVsync: P.perVsync, saves: P.saves, longTasks: P.longTasks,
  heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null}; P.reset(); return r; })()`;

// Scenes run in order in one session. Each setup returns a string describing what is on screen.
const SCENES = [
  {name: 'hub', setup: `'hub idle'`},
  {name: 'nex', setup: `(() => {
    selectedBiome = 6; enterPortalHunt('peaceful');
    if (currentBiome !== 6) throw Error('could not enter biome 6');
    huntTarget = 'Nex'; enemies = [makeEnemy('Nex', 1000)]; enemy = enemies[0];
    autoCombat = true;
    // God mode, and push Nex through its phases so every special attack is drawn.
    clearInterval(window.__perfCheat);
    window.__perfCheat = setInterval(() => {
      hp = maxHP();
      const nex = enemies.find(isNex);
      if (nex && nex.hp > 0 && !nex.nexSpecial) nex.hp = Math.max(1, nex.hp - nex.max * 0.02);
      if (nex && nex.hp <= 1) { enemies = [makeEnemy('Nex', 1000)]; enemy = enemies[0]; }
    }, 250);
    return 'Nex in biome 6, auto combat, god mode';
  })()`},
  // A busy fight: Nex plus a superior add, about 8 tinted hitsplats alive at once and
  // the superior red glow. Exercises the per-draw canvas filters and shadow glows.
  {name: 'fight', setup: `(() => {
    selectedBiome = 6; enterPortalHunt('peaceful');
    if (currentBiome !== 6) throw Error('could not enter biome 6');
    huntTarget = 'Nex';
    const spawn = () => { const nex = makeEnemy('Nex', 1000), add = makeEnemy('Nex', 700); add.superior = true; enemies = [nex, add]; enemy = nex; };
    spawn(); autoCombat = true;
    const tints = ['poison', 'healingItem', 'purple', 'green', 'bloodShield', 'elysianReflection', undefined];
    let n = 0;
    clearInterval(window.__perfCheat);
    window.__perfCheat = setInterval(() => {
      hp = maxHP();
      if (!enemies.some(e => e.hp > 0)) spawn();
      for (const e of enemies) if (e.hp > 0) { e.hp = Math.max(1, e.hp); e.nexSpecial = null; }
      const e = enemies[n % 2];
      splats.push({x: e.x - 40 + (n * 23) % 80, y: floor - 160, t: clock, text: 10 + n % 90, color: '#fff', tint: tints[n % tints.length]});
      n++;
    }, 150);
    return 'Nex + superior add, ~8 live tinted hitsplats, god mode';
  })()`},
];

const pct = (a, p) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p / 100 * s.length))]; };
const f1 = n => n.toFixed(1).padStart(6);

function summarize(name, r, secs) {
  const repeats = r.perVsync.filter(n => n === 0).length, drops = r.perVsync.filter(n => n > 1).length;
  console.log(`\n== ${name} (${secs} s) ==`);
  console.log(`loop() cost ms     p50 ${f1(pct(r.frames, 50))}  p95 ${f1(pct(r.frames, 95))}  p99 ${f1(pct(r.frames, 99))}  max ${f1(Math.max(0, ...r.frames))}  (${r.frames.length} ticks, ${(r.frames.length / secs).toFixed(1)}/s)`);
  console.log(`tick gap ms        p50 ${f1(pct(r.gaps, 50))}  p95 ${f1(pct(r.gaps, 95))}  max ${f1(Math.max(0, ...r.gaps))}  gaps >33 ms: ${r.gaps.filter(g => g > 33).length}`);
  console.log(`display frames     ${r.perVsync.length} (${(r.perVsync.length / secs).toFixed(1)}/s)  repeated: ${repeats} (${(100 * repeats / Math.max(1, r.perVsync.length)).toFixed(1)}%)  doubled-up: ${drops}`);
  console.log(`long tasks >50 ms  ${r.longTasks.length}  max ${f1(Math.max(0, ...r.longTasks))}`);
  console.log(`saves              ${r.saves.length}  total ${f1(r.saves.reduce((a, b) => a + b, 0))} ms  max ${f1(Math.max(0, ...r.saves))}`);
  if (r.heapMB !== null) console.log(`JS heap            ${r.heapMB.toFixed(1)} MB`);
}

// Self time per function from a CDP Profiler profile.
function hotFunctions(profile) {
  const byId = new Map(profile.nodes.map(n => [n.id, n]));
  const self = new Map();
  let total = 0;
  profile.samples.forEach((id, i) => {
    const dt = (profile.timeDeltas[i] || 0) / 1000;
    total += dt;
    const cf = byId.get(id).callFrame;
    const file = cf.url.split('/').pop() || '(native)';
    const key = `${cf.functionName || '(anonymous)'}  ${file}:${cf.lineNumber + 1}:${cf.columnNumber + 1}`;
    self.set(key, (self.get(key) || 0) + dt);
  });
  return {total, rows: [...self].sort((a, b) => b[1] - a[1])};
}

// Renderer and GPU work outside JavaScript (style, layout, paint, raster, GPU),
// from a trace taken over the same window. Durations are summed per event name.
const TRACE_CATEGORIES = 'devtools.timeline,disabled-by-default-devtools.timeline,gpu,viz,cc';
const TRACE_NAMES = new Set(['UpdateLayoutTree', 'Layout', 'Paint', 'PrePaint', 'Layerize', 'UpdateLayer', 'Commit',
  'RasterTask', 'GPUTask', 'Canvas2DLayerBridge::FlushRecording', 'CanvasResourceProvider::FlushCanvas',
  'Display::DrawAndSwap', 'GpuChannel::ExecuteDeferredRequest']);
async function traceTotals(cdp, ms) {
  const events = [];
  cdp.on('Tracing.dataCollected', ({value}) => events.push(...value));
  const done = new Promise(r => cdp.on('Tracing.tracingComplete', r));
  await cdp.send('Tracing.start', {traceConfig: {includedCategories: TRACE_CATEGORIES.split(',')}, transferMode: 'ReportEvents'});
  await sleep(ms);
  await cdp.send('Tracing.end');
  await done;
  const totals = new Map();
  for (const e of events) if (e.ph === 'X' && TRACE_NAMES.has(e.name)) totals.set(e.name, (totals.get(e.name) || 0) + (e.dur || 0) / 1000);
  return [...totals].sort((a, b) => b[1] - a[1]);
}

const failures = [];
const game = launchGame('perf', {seedSave: SEED, onExit: code => failures.push('electron exited, code ' + code)});
console.log(SEED ? 'Profile: copy of your real save' : 'Profile: fresh character');
const t0 = Date.now();
try {
  const cdp = await game.connect();
  cdp.on('Runtime.exceptionThrown', ({exceptionDetails: e}) => failures.push('uncaught: ' + (e.exception?.description || e.text)));
  await cdp.send('Runtime.enable');
  const boot = await waitForBoot(cdp, game, 90_000, 50);
  if (!boot.ready) throw Error('game did not boot: ' + (boot.error || 'timeout'));
  const nav = await cdp.evaluate(`(() => { const n = performance.getEntriesByType('navigation')[0]; return {dcl: n.domContentLoadedEventEnd, load: n.loadEventEnd, now: performance.now()}; })()`);
  console.log(`Boot: process start -> game ready ${((Date.now() - t0) / 1000).toFixed(2)} s | page: DOMContentLoaded ${nav.dcl.toFixed(0)} ms, load ${nav.load.toFixed(0)} ms, ready by ${nav.now.toFixed(0)} ms`);

  // The fresh profile asks for a name; answer it so the hub loop runs.
  await cdp.evaluate(`(() => { if (!playerNamePromptOpen) return; const f = document.querySelector('form[role=dialog]'); f.querySelector('input').value = 'Perf'; f.requestSubmit(); })()`);
  await sleep(500);
  if (await cdp.evaluate('playerNamePromptOpen')) throw Error('name prompt did not close');
  await cdp.evaluate(INSTRUMENT);
  if (NO_FX) await cdp.evaluate(`for (const k of ['filter', 'shadowBlur']) Object.defineProperty(g, k, {get: () => k === 'filter' ? 'none' : 0, set() {}})`);
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', {interval: 250});

  if (!ONLY || ONLY === 'menus') {
    console.log('\n== menus: ms to open (sync = handler + layout, shown = on screen), 3 opens each ==');
    for (const [name, runs] of await cdp.evaluate(MENUS)) {
      if (typeof runs === 'string') { failures.push(`menu ${name}: ${runs}`); continue; }
      console.log(`  ${name.padEnd(16)} ` + runs.map(([a, b]) => `sync ${f1(a)} shown ${f1(b)}`).join('  |  '));
    }
  }
  for (const scene of SCENES) {
    if (ONLY && scene.name !== ONLY) continue;
    const what = await cdp.evaluate(scene.setup);
    await sleep(2000); // let the scene settle (art decode, first spawns)
    await cdp.evaluate('window.__perf.reset()');
    await cdp.send('Profiler.start');
    await sleep(SECONDS * 1000);
    const {profile} = await cdp.send('Profiler.stop');
    summarize(`${scene.name}: ${what}`, await cdp.evaluate(COLLECT), SECONDS);
    const hot = hotFunctions(profile);
    console.log(`CPU self time, top ${TOP} of ${hot.total.toFixed(0)} ms sampled:`);
    for (const [k, ms] of hot.rows.slice(0, TOP)) console.log(`  ${f1(ms)} ms ${f1(100 * ms / hot.total)}%  ${k}`);
    const traceSecs = 5;
    console.log(`Renderer/GPU work, ms per second (trace over ${traceSecs} s):`);
    for (const [k, ms] of await traceTotals(cdp, traceSecs * 1000)) console.log(`  ${f1(ms / traceSecs)}  ${k}`);
  }
} catch (e) {
  failures.push('harness: ' + e.message);
} finally {
  await game.stop();
  game.removeProfile();
}
if (failures.length) { console.error('\nPERF RUN FAILED:\n' + failures.map(f => '  ' + f).join('\n')); process.exit(1); }
