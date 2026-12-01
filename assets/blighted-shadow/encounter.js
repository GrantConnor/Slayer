/* Blighted Shadow uses the fist center as its combat position. All positions are
   in arena coordinates; positive player height is measured above the bridge. */
const BLIGHTED_SHADOW = 'Blighted Shadow';
const shadowParts = {};
const shadowReachDuration = .35;
const shadowStrikeDuration = shadowReachDuration / 2;
const shadowImpactDuration = .24;
const shadowCounterDuration = 2.4;
const shadowRetractDuration = .55;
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
  if (age < -shadowReachDuration) return 'raised';
  if (age < 0) return 'reach';
  if (age < shadowImpactDuration) return 'impact';
  if (age < shadowImpactDuration + shadowCounterDuration) return 'exposed';
  if (age < shadowImpactDuration + shadowCounterDuration + shadowRetractDuration) return 'withdraw';
  return 'idle';
}

function tickShadowBoss(e) {
  if (clock < e.nextAttack) return;
  const target = window.slayerParty?.combatTarget?.(e)?.x ?? x;
  e.x = Math.max(95, Math.min(WORLD_WIDTH - 95, target));
  const side = e.x < WORLD_WIDTH / 2 ? -1 : 1;
  e.shadowSlam = {id: crypto.randomUUID(), at: clock + 1.55, side};
  e.nextAttack = e.shadowSlam.at + shadowImpactDuration + shadowCounterDuration + shadowRetractDuration + 1;
}

function shadowFist(e) {
  // The distal knuckles span source pixels 217..447 in the right slam sprite.
  const side = e.shadowSlam?.side ?? 1;
  const shoulderOffset = 118;
  const idealBody = e.x - side * (shoulderOffset + 250);
  const body = Math.max(190, Math.min(WORLD_WIDTH - 190, idealBody));
  const shoulder = body + side * shoulderOffset;
  const stretch = Math.abs(e.x - shoulder) / 278;
  return {body, shoulder, stretch, halfWidth: 115 * stretch};
}

function shadowWeaponOverlaps(e, px, height, facing, reach) {
  if (shadowPhase(e) !== 'exposed' || Math.abs(height) >= 60) return false;
  const distance = (e.x - px) * facing;
  const radius = shadowFist(e).halfWidth;
  return distance >= -radius && distance <= radius + reach;
}

function shadowLocalImpact() {
  if (currentBiome !== 12 || !combatReady()) return;
  const e = enemies.find(v => v.name === BLIGHTED_SHADOW && v.hp > 0);
  if (!e || shadowPhase(e) !== 'impact' || lastLocalShadowImpact === e.shadowSlam.id) return;
  if (Math.abs(e.x - x) > shadowFist(e).halfWidth + 20 || y >= 70) return;
  lastLocalShadowImpact = e.shadowSlam.id;
  const damage = boonDamage(resolveIncomingDamage(e.damage, e, 'special'));
  if (damage > 0) ccDamage(e, 'slam');
  mossyPlayerDamage(e, damage, 'Blighted Shadow fist slam');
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
  if (phase === 'raised') weight = Math.min(1, Math.max(0, (clock-e.shadowSlam.at+1.55)/.7));
  if (phase === 'withdraw') weight = Math.max(0, 1-(clock-e.shadowSlam.at-shadowImpactDuration-shadowCounterDuration)/shadowRetractDuration);
  const body = WORLD_WIDTH/2 + (fist.body-WORLD_WIDTH/2)*weight;
  const chest = floor - 202 + Math.sin(clock * 2)*2;
  const grounded = phase === 'impact' || phase === 'exposed';
  g.save();
  g.beginPath(); g.rect(0, 0, WORLD_WIDTH, floor-3); g.clip();
  for (const sign of [-1, 1]) {
    if (grounded && sign === side) continue;
    let pose = sign === side && active ? phase : 'idle';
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
  if (active && phase !== 'withdraw') {
    drawShadowPart('landing-shadow', e.x, floor, fist.halfWidth/155, .58);
  }
  if (grounded) {
    drawShadowPart('arm-' + (side < 0 ? 'left' : 'right') + '-slam',
      fist.shoulder, chest, fist.stretch, (floor-chest)/335);
  }
  const width = 180;
  g.fillStyle = '#231724'; g.fillRect(body-width/2, chest+66, width, 8);
  g.fillStyle = grounded ? '#bb70cf' : '#85429e';
  g.fillRect(body-width/2, chest+66, width*e.hp/e.max, 8);
}
