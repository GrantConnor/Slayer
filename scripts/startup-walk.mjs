// Startup stutter probe: boots the real game, and the moment it is ready walks the player
// right then left (holding D, then A) while recording every displayed frame. Reports frame
// rate per second and, for each stutter, what the renderer was doing at that moment
// (garbage collection, image decoding, layout/paint, GPU work, hottest JS functions),
// plus the files the game requested during the walk.
// Run with `npm run perf:walk [-- --seconds N] [--fresh] [--warm]`. Default 4 s; --fresh starts from
// an empty profile instead of a copy of your real save (never written).
import fs from 'node:fs';
import {launchGame, waitForBoot, sleep, realSave} from './lib/game.mjs';

const args = process.argv.slice(2);
const SECONDS = Number(args[args.indexOf('--seconds') + 1]) || 4;
const SEED = !args.includes('--fresh') && fs.existsSync(realSave) ? realSave : null;
// --warm: boot once first, then measure a second launch on the same profile, as a player's
// usual launch is (Chromium keeps compiled GPU shaders and script code cached in the profile).
const WARM = args.includes('--warm');
const TRACE_CATEGORIES = ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame', 'v8', 'v8.gc', 'blink.image_decode', 'cc', 'gpu', 'viz', 'disabled-by-default-gpu.service', 'skia', 'disabled-by-default-skia', 'disabled-by-default-skia.gpu', 'disabled-by-default-skia.shaders'];
// Trace events worth naming when they overlap a stutter, with a readable label.
const CAUSES = new Map([
  ['MinorGC', 'GC (minor)'], ['MajorGC', 'GC (major)'], ['V8.GC_SCAVENGER', 'GC (minor)'], ['V8.GC_MARK_COMPACTOR', 'GC (major)'],
  ['Decode Image', 'image decode'], ['ImageDecodeTask', 'image decode'], ['Decode LazyPixelRef', 'image decode'],
  ['Layout', 'layout'], ['UpdateLayoutTree', 'style recalc'], ['Paint', 'paint'], ['PrePaint', 'pre-paint'],
  ['Commit', 'commit'], ['RasterTask', 'raster'], ['GPUTask', 'GPU task'], ['Display::DrawAndSwap', 'GPU draw+swap'],
  ['EvaluateScript', 'script evaluate'], ['v8.compile', 'compile'], ['ParseHTML', 'parse HTML'],
  ['ResourceReceivedData', 'file received'], ['ResourceFinish', 'file finished'], ['TimerFire', 'timer callback'],
]);

const failures = [];
if (WARM) {
  const first = launchGame('walk', {seedSave: SEED});
  const c = await first.connect();
  if (!(await waitForBoot(c, first, 90_000)).ready) throw Error('warm-up launch did not boot');
  await sleep(5000); // let the first launch draw and cache its shaders
  await first.stop();
}
const game = launchGame('walk', {seedSave: SEED, keep: WARM, onExit: code => failures.push('electron exited, code ' + code)});
console.log((SEED ? 'Profile: copy of your real save' : 'Profile: fresh character') + (WARM ? ', second launch (warm caches)' : ', first launch (cold caches)'));
try {
  const cdp = await game.connect();
  cdp.on('Runtime.exceptionThrown', ({exceptionDetails: e}) => failures.push('uncaught: ' + (e.exception?.description || e.text)));
  const requests = [];
  cdp.on('Network.requestWillBeSent', p => requests.push({url: p.request.url, ts: p.timestamp * 1e6}));
  const events = [];
  cdp.on('Tracing.dataCollected', ({value}) => events.push(...value));
  const traced = new Promise(r => cdp.on('Tracing.tracingComplete', r));
  await Promise.all([cdp.send('Runtime.enable'), cdp.send('Network.enable'), cdp.send('Profiler.enable')]);
  await cdp.send('Profiler.setSamplingInterval', {interval: 200});

  // Start recording before boot finishes, so nothing from the first seconds is missed.
  await cdp.send('Tracing.start', {traceConfig: {includedCategories: TRACE_CATEGORIES}, transferMode: 'ReportEvents'});
  await cdp.send('Profiler.start');
  const boot = await waitForBoot(cdp, game, 90_000, 20);
  if (!boot.ready) throw Error('game did not boot: ' + (boot.error || 'timeout'));

  // Every requestAnimationFrame timestamp, plus loop() cost, from boot onward. console.timeStamp
  // puts a marker in the trace so page time can be lined up with trace time.
  await cdp.evaluate(`(() => {
    if (typeof loop !== 'function') throw Error('game global loop not found');
    const W = window.__walk = {raf: [], loopMs: [], loopAt: [], start: performance.now()};
    console.timeStamp('walk-start');
    const raf = t => { W.raf.push(t); requestAnimationFrame(raf); };
    requestAnimationFrame(raf);
    const orig = loop;
    window.loop = function (t) { const s = performance.now(); try { return orig(t); } finally { W.loopAt.push(s); W.loopMs.push(performance.now() - s); } };
  })()`);
  await cdp.evaluate(`(() => { if (!playerNamePromptOpen) return; const f = document.querySelector('form[role=dialog]'); f.querySelector('input').value = 'Walk'; f.requestSubmit(); })()`);

  const key = async (type, code, vk) => cdp.send('Input.dispatchKeyEvent', {type, code, key: code === 'KeyD' ? 'd' : 'a', windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk});
  const half = SECONDS * 500;
  const xs = [];
  const track = async ms => { const end = Date.now() + ms; while (Date.now() < end) { xs.push(await cdp.evaluate('Math.round(x)')); await sleep(250); } };
  await key('rawKeyDown', 'KeyD', 68); await track(half); await key('keyUp', 'KeyD', 68);
  await key('rawKeyDown', 'KeyA', 65); await track(half); await key('keyUp', 'KeyA', 65);

  const W = await cdp.evaluate(`(() => { const W = window.__walk; return {raf: W.raf, loopMs: W.loopMs, loopAt: W.loopAt, start: W.start}; })()`);
  const {profile} = await cdp.send('Profiler.stop');
  await cdp.send('Tracing.end');
  await traced;

  // Line page time up with trace time through the walk-start marker.
  const mark = events.find(e => e.name === 'TimeStamp' && e.args?.data?.message === 'walk-start');
  if (!mark) throw Error('walk-start marker missing from the trace');
  const toTrace = ms => mark.ts + (ms - W.start) * 1000; // page ms -> trace µs
  const since = us => (us - mark.ts) / 1e6;               // trace µs -> s since walk start

  const gaps = W.raf.slice(1).map((t, i) => ({at: W.raf[i], ms: t - W.raf[i]}));
  const vsync = [...gaps.map(g => g.ms)].sort((a, b) => a - b)[Math.floor(gaps.length / 2)];
  console.log(`\nWalked right then left for ${SECONDS} s from the moment the game was ready. Player x every 250 ms: ${xs.join(' ')}`);
  console.log(`Display refresh ~${(1000 / vsync).toFixed(0)} Hz (median frame ${vsync.toFixed(1)} ms). A stutter = a frame that took over 1.5x that.`);

  console.log('\nsecond  fps   worst frame  stutters  loop() max');
  for (let s = 0; s < SECONDS; s++) {
    const inSec = gaps.filter(g => g.at - W.start >= s * 1000 && g.at - W.start < (s + 1) * 1000);
    const loops = W.loopMs.filter((_, i) => W.loopAt[i] - W.start >= s * 1000 && W.loopAt[i] - W.start < (s + 1) * 1000);
    console.log(`${String(s).padStart(4)}  ${String(inSec.length).padStart(5)}  ${Math.max(0, ...inSec.map(g => g.ms)).toFixed(1).padStart(9)} ms  ${String(inSec.filter(g => g.ms > vsync * 1.5).length).padStart(7)}  ${Math.max(0, ...loops).toFixed(1).padStart(7)} ms`);
  }

  // CPU profile samples on trace time, for naming the JS running during a stutter.
  const nodes = new Map(profile.nodes.map(n => [n.id, n]));
  const samples = [];
  let t = profile.startTime;
  profile.samples.forEach((id, i) => { t += profile.timeDeltas[i]; samples.push({t, fn: nodes.get(id).callFrame}); });
  const jsIn = (a, b) => {
    const c = new Map();
    for (const s of samples) if (s.t >= a && s.t < b) { const k = `${s.fn.functionName || '(anon)'}${s.fn.url ? ' ' + s.fn.url.split('/').pop() + ':' + (s.fn.lineNumber + 1) : ''}`; c.set(k, (c.get(k) || 0) + 0.2); }
    return [...c].filter(([k]) => k !== '(idle)').sort((x, y) => y[1] - x[1]).slice(0, 4).map(([k, ms]) => `${k} ${ms.toFixed(1)}ms`);
  };
  const causesIn = (a, b) => {
    const c = new Map();
    for (const e of events) {
      if (e.ph !== 'X' || !e.dur || !CAUSES.has(e.name)) continue;
      const o = Math.min(b, e.ts + e.dur) - Math.max(a, e.ts);
      if (o > 0) c.set(CAUSES.get(e.name), (c.get(CAUSES.get(e.name)) || 0) + o / 1000);
    }
    return [...c].filter(([, ms]) => ms >= 0.5).sort((x, y) => y[1] - x[1]).map(([k, ms]) => `${k} ${ms.toFixed(1)}ms`);
  };
  const stutters = gaps.filter(g => g.ms > vsync * 1.5);
  console.log(`\nStutters: ${stutters.length} of ${gaps.length} frames. Worst 20, with what overlapped each one:`);
  for (const g of [...stutters].sort((a, b) => b.ms - a.ms).slice(0, 20).sort((a, b) => a.at - b.at)) {
    const a = toTrace(g.at), b = toTrace(g.at + g.ms);
    const files = requests.filter(r => r.ts >= a - 50_000 && r.ts < b).length;
    console.log(`  ${since(a).toFixed(2).padStart(5)} s  ${g.ms.toFixed(1).padStart(6)} ms | ${causesIn(a, b).join(', ') || '-'}${files ? ` | ${files} files requested` : ''}`);
    const js = jsIn(a, b);
    if (js.length) console.log(`                   JS: ${js.join(', ')}`);
  }

  // Everything traced inside the worst stutter (any thread, any category), to name GPU-side work.
  const worst = [...stutters].sort((a, b) => b.ms - a.ms)[0];
  if (worst) {
    const a = toTrace(worst.at), b = toTrace(worst.at + worst.ms), c = new Map();
    for (const e of events) { if (e.ph !== 'X' || !e.dur) continue; const o = Math.min(b, e.ts + e.dur) - Math.max(a, e.ts); if (o > 0) c.set(e.name, (c.get(e.name) || 0) + o / 1000); }
    console.log(`\nInside the worst stutter (${worst.ms.toFixed(0)} ms at ${since(a).toFixed(2)} s), all traced work:`);
    for (const [k, ms] of [...c].sort((x, y) => y[1] - x[1]).slice(0, 25)) console.log(`  ${ms.toFixed(1).padStart(7)} ms  ${k}`);
  }

  // Totals per second for the main suspects.
  console.log('\nRenderer work per second of the walk (ms):');
  const kinds = ['GC (minor)', 'GC (major)', 'image decode', 'style recalc', 'layout', 'paint', 'GPU task', 'GPU draw+swap'];
  console.log('second  ' + kinds.map(k => k.padStart(13)).join(''));
  for (let s = 0; s < SECONDS; s++) {
    const a = mark.ts + s * 1e6, b = a + 1e6, c = new Map(causesIn(a, b).map(x => { const m = /^(.*) ([\d.]+)ms$/.exec(x); return [m[1], m[2]]; }));
    console.log(String(s).padStart(4) + '    ' + kinds.map(k => String(c.get(k) || '0').padStart(13)).join(''));
  }

  const during = requests.filter(r => r.ts >= mark.ts);
  const byDir = new Map();
  for (const r of during) { const u = decodeURIComponent(r.url.replace(/^slayer:\/\/game\//, '')); const k = u.startsWith('data:') ? 'generated (data: URL)' : u.split('/').slice(0, 3).join('/'); byDir.set(k, (byDir.get(k) || 0) + 1); }
  console.log(`\nFiles requested during the walk: ${during.length}`);
  for (const [k, n] of [...byDir].sort((a, b) => b[1] - a[1]).slice(0, 12)) console.log(`  ${String(n).padStart(4)}  ${k}`);
} catch (e) {
  failures.push('harness: ' + e.message);
} finally {
  await game.stop();
  game.removeProfile();
}
if (failures.length) { console.error('\nWALK RUN FAILED:\n' + failures.map(f => '  ' + f).join('\n')); process.exit(1); }
