// Header bar test: boots the real game and drives the top bar with real mouse
// and keyboard input. Run with `npm run test:header`.
import {launchGame, waitForBoot, sleep} from './lib/game.mjs';

const failures = [];
const check = (ok, what) => { if (!ok) failures.push(what); };
const game = launchGame('headertest', {onExit: code => failures.push('electron exited, code ' + code)});
const STATES = ['current', 'checking', 'available', 'blocked', 'error', 'restarting'];

async function run() {
  const cdp = await game.connect();
  cdp.on('Runtime.exceptionThrown', ({exceptionDetails: e}) => failures.push('uncaught: ' + (e.exception?.description || e.text)));
  await cdp.send('Runtime.enable');
  const boot = await waitForBoot(cdp, game, 90_000);
  if (!boot.ready) throw Error('game did not boot: ' + (boot.error || 'timeout'));
  await cdp.evaluate(`(() => { const f = document.querySelector('form[role=dialog]'); if (f) { f.querySelector('input').value = 'Header'; f.requestSubmit(); } })()`);
  await sleep(300);

  const js = cdp.evaluate;
  const rect = sel => js(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r && r.width ? {x: r.x, y: r.y, w: r.width, h: r.height, b: r.bottom, r: r.right} : null; })()`);
  const click = async sel => {
    const r = await rect(sel);
    if (!r) throw Error('not visible: ' + sel);
    const x = r.x + r.w / 2, y = r.y + r.h / 2;
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
      await cdp.send('Input.dispatchMouseEvent', {type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1});
    await sleep(150);
  };
  const key = async (code, k, vk) => {
    for (const type of ['keyDown', 'keyUp']) await cdp.send('Input.dispatchKeyEvent', {type, code, key: k, windowsVirtualKeyCode: vk, text: type === 'keyDown' && k.length === 1 ? k : undefined});
    await sleep(150);
  };
  const shown = sel => js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && !e.hidden && e.getClientRects().length > 0; })()`);

  // Layout: one bar, as wide as the game, sitting on its top edge.
  const bar = await rect('#hotkeyLegend'), canvas = await rect('#c');
  check(bar && canvas && Math.abs(bar.w - canvas.w) <= 2, `bar width ${bar?.w} != game width ${canvas?.w}`);
  check(bar && canvas && Math.abs(canvas.y - bar.b) <= 3, `bar bottom ${bar?.b} not on game top ${canvas?.y}`);
  check(bar && bar.h <= 64, `bar too tall at full width: ${bar?.h}px`);
  check(!(await js(`!!document.querySelector('main > h2')`)), 'old title heading still present');
  const gaps = await js(`(() => { const b = document.getElementById('hotkeyLegend').getBoundingClientRect(), s = document.getElementById('slayerStage').getBoundingClientRect(); return [b.top, innerHeight - s.bottom]; })()`);
  check(Math.abs(gaps[0] - gaps[1]) <= 2, `game not vertically centred: ${Math.round(gaps[0])}px above, ${Math.round(gaps[1])}px below`);

  // Version chip and update states.
  check(/^Alpha \d+\.\d+\.\d+$/.test(await js(`document.getElementById('gameVersionHeading').textContent`)), 'version label');
  check(STATES.includes(await js(`document.getElementById('checkUpdates').dataset.state`)), 'chip has a known state');
  await js(`applyUpdateStatus({state: 'available', message: 'Installed Alpha 1.0.0 · Latest Alpha 1.0.1 · New revision available.', canRestart: true})`);
  check(await js(`document.getElementById('checkUpdates').dataset.state`) === 'available', 'chip state available');
  check(await js(`document.getElementById('updateStatus').textContent`) === 'Latest Alpha 1.0.1 · New revision available.', 'available message shown beside chip');
  check(await shown('#restartUpdate'), 'restart button shown when canRestart');
  check((await js(`document.getElementById('checkUpdates').title`)).includes('Installed Alpha 1.0.0'), 'full message on hover');
  await js(`applyUpdateStatus({state: 'current', message: 'Installed Alpha 1.0.1 · Up to date.', canRestart: false})`);
  check(await js(`document.getElementById('updateStatus').textContent`) === '', 'no visible text when up to date');
  check(!(await shown('#restartUpdate')), 'restart button hidden when current');

  // Menu buttons open their windows.
  await click('[data-hud=inventory]');
  check(!(await js('inv.hidden')), 'Inventory button opens inventory');
  await key('Escape', 'Escape', 27);
  check(await js('inv.hidden'), 'Esc closes inventory');
  await click('[data-hud=log]');
  check(!(await js('logPanel.hidden')), 'Collection Log button opens the log');
  // Open windows sit over the bar (as they did over the old controls panel), so close them with their hotkeys.
  await key('KeyC', 'c', 67);
  check(await js('logPanel.hidden'), 'C closes the log');
  await click('[data-hud=achievements]');
  check(!(await js('achPanel.hidden')) && await js('achPanelMode') === 'achievements', 'Achievements button opens achievements');
  await key('KeyK', 'k', 75);
  check(await js('achPanel.hidden'), 'K closes achievements');
  await click('#hotkeyLegend .hudTime');
  check(!(await js('achPanel.hidden')) && await js('achPanelMode') === 'time', 'timer opens Total Time Played');
  await js('achClose()');

  // Nametags toggle.
  const before = await js('showPlayerNametags');
  await click('[data-hud=nametags]');
  check(await js('showPlayerNametags') === !before, 'nametag button toggles');
  check(await js(`document.querySelector('[data-hud=nametags]').getAttribute('aria-pressed')`) === String(!before), 'nametag aria-pressed');

  // Popovers.
  await click('[data-hud=music]');
  check(await shown('.hudPop[data-pop=music]'), 'music popover opens');
  check(await shown('.hudPop[data-pop=music] input[type=range]'), 'music slider inside popover');
  await key('Escape', 'Escape', 27);
  check(!(await shown('.hudPop[data-pop=music]')), 'Esc closes music popover');
  check(await js('inv.hidden'), 'Esc on popover does not open anything');
  await click('[data-hud=keys]');
  check(await shown('.hudPop[data-pop=keys]'), 'controls popover opens');
  const keysText = await js(`[...document.querySelectorAll('.hudPop[data-pop=keys] kbd')].map(k => k.textContent).join(',')`);
  check(keysText === 'LMB,E,B,P,Esc,J', 'controls popover lists the six keys, got ' + keysText);
  await click('[data-hud=music]');
  check(await shown('.hudPop[data-pop=music]') && !(await shown('.hudPop[data-pop=keys]')), 'opening one popover closes the other');
  await cdp.send('Input.dispatchMouseEvent', {type: 'mousePressed', x: 5, y: (await rect('#c')).b + 20, button: 'left', buttons: 1, clickCount: 1});
  await cdp.send('Input.dispatchMouseEvent', {type: 'mouseReleased', x: 5, y: (await rect('#c')).b + 20, button: 'left', buttons: 0, clickCount: 1});
  await sleep(150);
  check(!(await shown('.hudPop[data-pop=music]')), 'outside click closes popover');

  // Hotkeys still work.
  await js('c.focus()');
  await key('KeyI', 'i', 73);
  check(!(await js('inv.hidden')), 'I opens inventory');
  await key('Escape', 'Escape', 27);
  check(await js('document.activeElement === c') && await js('getComputedStyle(c).outlineStyle') === 'none', 'focused game canvas shows no selection outline');

  // Party controls live in a popover off the bar.
  check(!(await shown('#partyHost')), 'party controls hidden until the Party button is clicked');
  await click('[data-hud=party]');
  check(await shown('.hudPop[data-pop=party] #partyHost') && await shown('#partyCodeInput') && await shown('#partyJoin'), 'Party popover shows Host, room code and Join');
  await click('#partyCodeInput');
  await key('KeyI', 'i', 73);
  check(await js('inv.hidden') && await shown('.hudPop[data-pop=party]'), 'typing in the room code box does not trigger hotkeys or close the popover');
  await key('Escape', 'Escape', 27);
  await click('[data-hud=party]');
  check(!(await shown('.hudPop[data-pop=party]')), 'Party button closes its popover');

  // The bar stays one row from the 960px minimum window up, compacting as it narrows.
  const labelShown = () => js(`getComputedStyle(document.querySelector('[data-hud=log] .hudLabel')).display !== 'none'`);
  for (const [width, labels] of [[1600, true], [1440, true], [1199, true], [1049, true], [960, true]]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {width, height: 800, deviceScaleFactor: 1, mobile: false});
    await sleep(300);
    const r = await rect('#hotkeyLegend');
    const spill = await js(`[...document.querySelectorAll('#hotkeyLegend button, #hotkeyLegend input')].filter(e => e.getClientRects().length && e.getBoundingClientRect().right > innerWidth + 1).length`);
    check(r && r.h <= 64, `bar is one row at ${width}px (${r && r.h}px tall)`);
    check(spill === 0, `${spill} bar controls past the right edge at ${width}px`);
    check((await labelShown()) === labels, `book button labels ${labels ? 'shown' : 'hidden'} at ${width}px`);
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');
}

const started = Date.now();
try { await run(); } catch (e) { failures.push('harness: ' + e.message); }
finally { await game.stop(); game.removeProfile(); }
const secs = ((Date.now() - started) / 1000).toFixed(1);
if (failures.length) { console.error(`HEADER TEST FAILED (${secs} s):\n` + failures.map(f => '  ' + f).join('\n')); process.exit(1); }
console.log(`Header test passed (${secs} s).`);
