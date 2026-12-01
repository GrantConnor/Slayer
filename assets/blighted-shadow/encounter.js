/* Blighted Shadow uses the fist center as its combat position. All positions are
   in arena coordinates; positive player height is measured above the bridge. */
const BLIGHTED_SHADOW = 'Blighted Shadow';
const shadowParts = {};
const shadowReachDuration = .35;
const shadowStrikeDuration = .16;
const shadowWindupDuration = 1.45;
const shadowLockDuration = .78;
const shadowImpactDuration = .24;
const shadowCounterDuration = 2.4;
const shadowRetractDuration = .55;
const shadowSwipeWindup = 1.15;
const shadowSwipeDuration = 1.6;
const shadowSwipeRadius = 72;
const shadowSwipeClearance = 75;
let lastLocalShadowImpact = '';

async function loadShadowParts() {
  const base = 'assets/blighted-shadow/';
  const rig = await (await fetch(base + 'rig.json')).json();
  await Promise.all(Object.entries(rig.sprites).map(async ([name, part]) => {
    const image = new Image();
    image.src = base + name + '.png';
    await image.decode();
    shadowParts[name] = {image, pivot: part.pivotPx};
  }));
}

function shadowPhase(e, now = clock) {
  const attack = e.shadowSlam;
  if (!attack) return 'idle';
  const age = now - attack.at;
  if (attack.kind === 'swipe') {
    if (age < 0) return 'drag';
    return age < shadowSwipeDuration ? 'sweep' : 'idle';
  }
  if (age < -shadowReachDuration) return 'raised';
  if (age < 0) return 'reach';
  if (age < shadowImpactDuration) return 'impact';
  if (attack.kind === 'double-first') return 'withdraw';
  if (age < shadowImpactDuration + shadowCounterDuration) return 'exposed';
  if (age < shadowImpactDuration + shadowCounterDuration + shadowRetractDuration) return 'withdraw';
  return 'idle';
}

function tickShadowBoss(e) {
  const attack = e.shadowSlam;
  if (attack && attack.kind !== 'swipe' && clock < attack.at - shadowLockDuration) {
    const targetX = attack.targetId ? window.slayerParty?.shadowTargetX(attack.targetId) : x;
    if (Number.isFinite(targetX)) e.x = Math.max(95, Math.min(WORLD_WIDTH - 95, targetX));
  }
  if (clock < e.nextAttack) return;
  const target = window.slayerParty?.combatTarget?.(e);
  e.x = Math.max(95, Math.min(WORLD_WIDTH - 95, target?.x ?? x));
  const targetSide = e.x < WORLD_WIDTH / 2 ? -1 : 1;
  const second = attack?.kind === 'double-first';
  if (!second && e.hp <= e.max * .75 && attack?.kind === 'double-second') {
    e.shadowSlam = {kind: 'swipe', id: crypto.randomUUID(), at: clock + shadowSwipeWindup, side: -targetSide};
    e.nextAttack = e.shadowSlam.at + shadowSwipeDuration + 1;
    return;
  }
  const side = second ? -attack.side : targetSide;
  const kind = second ? 'double-second' : e.hp <= e.max * .75 ? 'double-first' : 'single';
  e.shadowSlam = {kind, id: crypto.randomUUID(), targetId: target?.id, at: clock + shadowWindupDuration, side};
  e.nextAttack = e.shadowSlam.at + shadowImpactDuration +
    (kind === 'double-first' ? .16 : shadowCounterDuration + shadowRetractDuration + 1);
}

function shadowFist(e) {
  // The distal knuckles span source pixels 217..447 in the right slam sprite.
  const side = e.shadowSlam?.side ?? 1;
  const shoulderOffset = 118;
  const crossesBody = side > 0 ? e.x < 390 : e.x > WORLD_WIDTH - 390;
  const idealBody = crossesBody ? e.x + side * 160 : e.x - side * (shoulderOffset + 250);
  const body = Math.max(190, Math.min(WORLD_WIDTH - 190, idealBody));
  const shoulder = body + side * shoulderOffset;
  const stretch = Math.abs(e.x - shoulder) / 278;
  return {body, shoulder, stretch, flip: (e.x-shoulder)*side < 0 ? -1 : 1, halfWidth: 115 * stretch};
}

function shadowWeaponOverlaps(e, px, height, facing, reach) {
  if (shadowPhase(e) !== 'exposed' || Math.abs(height) >= 60) return false;
  const distance = (e.x - px) * facing;
  const radius = shadowFist(e).halfWidth;
  return distance >= -radius && distance <= radius + reach;
}

function shadowClawX(attack, now) {
  const progress = Math.max(0, Math.min(1, (now-attack.at)/shadowSwipeDuration));
  // Scrape toward the first edge during the harmless windup.
  const windup = Math.max(0, Math.min(1, (attack.at-now)/shadowSwipeWindup));
  const distance = 32 + 55*windup + (WORLD_WIDTH-64)*progress;
  return attack.side > 0 ? distance : WORLD_WIDTH-distance;
}

function shadowObjective(e) {
  if (e?.shadowSlam?.kind === 'swipe') return 'Jump the sweeping claw';
  if (shadowPhase(e || {}) === 'exposed') return 'Strike the grounded fist!';
  if (e?.shadowSlam?.kind === 'double-first') return 'Two fists raised — dodge both slams';
  return 'Dodge the marked slam';
}

function shadowLocalImpact() {
  if (currentBiome !== 12 || !combatReady()) return;
  const e = enemies.find(v => v.name === BLIGHTED_SHADOW && v.hp > 0);
  if (!e?.shadowSlam || lastLocalShadowImpact === e.shadowSlam.id) return;
  const phase = shadowPhase(e);
  if (phase === 'sweep') {
    if (Math.abs(shadowClawX(e.shadowSlam, clock)-x) > shadowSwipeRadius+20 || y >= shadowSwipeClearance) return;
  } else if (phase !== 'impact' || Math.abs(e.x-x) > shadowFist(e).halfWidth+20 || y >= 70) return;
  lastLocalShadowImpact = e.shadowSlam.id;
  const minimum = Math.round(550 * raidDamageScale(e));
  const raw = minimum + Math.floor(Math.random() * (Math.max(minimum,e.damage) - minimum + 1));
  const damage = boonDamage(resolveIncomingDamage(raw, e, 'special'));
  if (damage > 0) ccDamage(e, 'slam');
  mossyPlayerDamage(e, damage, phase === 'sweep' ? 'Blighted Shadow claw sweep' : 'Blighted Shadow fist slam');
}

function drawShadowPart(name, px, py, sx, sy) {
  const {image, pivot} = shadowParts[name];
  g.drawImage(image, px - pivot[0]*sx, py - pivot[1]*sy, image.width*sx, image.height*sy);
}

function drawShadowBoss(e) {
  if (e.hp <= 0) return;
  const phase = shadowPhase(e), side = e.shadowSlam?.side ?? 1;
  const fist = shadowFist(e);
  const active = phase !== 'idle';
  let weight = active ? 1 : 0;
  if (phase === 'raised') weight = Math.min(1, Math.max(0, (clock-e.shadowSlam.at+shadowWindupDuration)/.7));
  if (phase === 'withdraw' && e.shadowSlam.kind !== 'double-first') weight = Math.max(0, 1-(clock-e.shadowSlam.at-shadowImpactDuration-shadowCounterDuration)/shadowRetractDuration);
  let body = WORLD_WIDTH/2 + (fist.body-WORLD_WIDTH/2)*weight;
  const swiping = phase === 'drag' || phase === 'sweep';
  let chest = floor - 202 + Math.sin(clock * 2)*2;
  if (swiping) {
    const lower = Math.min(1, Math.max(0, (clock-e.shadowSlam.at+shadowSwipeWindup)/.45));
    chest += 62*lower;
    body = shadowClawX(e.shadowSlam, clock) - side*300;
  }
  const grounded = phase === 'impact' || phase === 'exposed';
  g.save();
  g.beginPath(); g.rect(0, 0, WORLD_WIDTH, floor-3); g.clip();
  for (const sign of [-1, 1]) {
    if (grounded && sign === side) continue;
    if (swiping && sign === side) {
      drawShadowPart('arm-' + (side < 0 ? 'left' : 'right') + '-reach',
        body + side*118, chest, .65, .40);
      continue;
    }
    let pose = sign === side && active ? phase : 'idle';
    if (sign !== side && active && e.shadowSlam.kind === 'double-first') pose = 'raised';
    if (pose === 'withdraw') pose = 'reach';
    if (pose === 'reach' && phase === 'reach') {
      const remaining = e.shadowSlam.at - clock;
      if (remaining > shadowStrikeDuration) {
        pose = 'raised';
      } else {
        // Accelerate the visible downswing into the scheduled contact frame.
        const progress = 1 - remaining / shadowStrikeDuration;
        const swing = progress * progress;
        g.save();
        g.translate(fist.shoulder, chest);
        g.scale(fist.flip, 1);
        g.rotate(-side * .85 * (1-swing));
        drawShadowPart('arm-' + (side < 0 ? 'left' : 'right') + '-reach',
          0, 0, .72 + (fist.stretch-.72)*swing, .52 + ((floor-chest)/351-.52)*swing);
        g.restore();
        continue;
      }
    }
    const arm = 'arm-' + (sign < 0 ? 'left-' : 'right-') + pose;
    drawShadowPart(arm, body + sign*118, chest, pose === 'idle' ? .58 : .72, .52);
  }
  drawShadowPart('torso', body, chest, .73, .72);
  drawShadowPart('head', body + (active ? side*9 : 0), chest-32, .36, .36);
  g.restore();
  if (active && !swiping && phase !== 'withdraw') {
    drawShadowPart('landing-shadow', e.x, floor, fist.halfWidth/155, .58);
    const remaining = e.shadowSlam.at - clock;
    if (remaining > 0 && remaining <= shadowLockDuration) {
      g.save();
      g.strokeStyle = '#d591ef';
      g.lineWidth = 2;
      g.beginPath();
      g.ellipse(e.x, floor, fist.halfWidth, 8, 0, 0, Math.PI * 2);
      g.stroke();
      g.restore();
    }
  }
  if (grounded) {
    g.save();
    g.translate(fist.shoulder, chest);
    g.scale(fist.flip, 1);
    drawShadowPart('arm-' + (side < 0 ? 'left' : 'right') + '-slam',
      0, 0, fist.stretch, (floor-chest)/335);
    g.restore();
  }
  const width = 180;
  g.fillStyle = '#231724'; g.fillRect(body-width/2, chest+66, width, 8);
  g.fillStyle = grounded ? '#bb70cf' : '#85429e';
  g.fillRect(body-width/2, chest+66, width*e.hp/e.max, 8);
}
