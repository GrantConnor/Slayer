import {launchGame,waitForBoot} from './lib/game.mjs';
const game=launchGame('sh'+Date.now().toString(36));
try {
 const c=await game.connect();
 const boot=await waitForBoot(c,game,90000);
 if(!boot.ready)throw Error(JSON.stringify(boot));
 const result=await c.evaluate(`(async()=>{
  const check=(ok,msg)=>{if(!ok)throw Error(msg)};
  check(await raidAssets(),raidAssetError);
  const form=document.querySelector('form[role=dialog]');
  if(playerNamePromptOpen){form.querySelector('input').value='Tester';form.requestSubmit()}
  openPortal();
  [...portalGrid.querySelectorAll('button')].find(b=>b.textContent==='Playtest · Blighted Shadow').click();
  check(currentBiome===12&&enemies[0]?.name===BLIGHTED_SHADOW&&portalWindow.hidden,'direct Nexus playtest entry');
  raidLeave('Playtest complete');
  check(raidEnter(11,true),'golem entry');
  raidState.cleared=true;x=raidExitPosition();raidAdvance();
  const e=enemies[0];check(currentBiome===12&&e?.name===BLIGHTED_SHADOW,'arena entry');
  hp=maxHP();clock=e.nextAttack+.01;updateEnemies(0);
  check(shadowPhase(e)==='raised','windup');drawShadowBoss(e);
  const at=e.shadowSlam.at;
  clock=at-.8;x=WORLD_WIDTH/2;updateEnemies(0);check(e.x===x,'marker tracks movement during windup');
  const locked=e.x;
  clock=at-.77;x+=5;updateEnemies(0);check(e.x===locked,'marker locks before strike');
  clock=at+.01;x=locked+175*.77;updateEnemies(0);const dodgeHP=hp;shadowLocalImpact();
  check(e.x===locked&&hp===dodgeHP,'walking from lock clears the fist at contact');
  const part=drawShadowPart,arm='arm-'+(e.shadowSlam.side<0?'left':'right')+'-';
  function shownAt(offset){
    const parts=[]; drawShadowPart=(name,...args)=>{parts.push(name);part(name,...args)};
    try{clock=at+offset;drawShadowBoss(e);return parts}finally{drawShadowPart=part}
  }
  check(shownAt(-.18).includes(arm+'raised'),'hold before downswing');
  check(shownAt(-.165).includes(arm+'raised')&&shownAt(-.155).includes(arm+'reach'),'fast downswing');
  check(shownAt(0).includes(arm+'slam'),'contact at scheduled impact');
  clock=at+.03;x=e.x+shadowFist(e).halfWidth+30;const before=hp;shadowLocalImpact();check(hp===before,'horizontal dodge');
  x=e.x;y=85;shadowLocalImpact();check(hp===before,'vertical dodge');
  y=0;e.damage=4;shadowLocalImpact();const after=hp;shadowLocalImpact();check(before>after&&after===hp,'single impact');
  check(!shadowWeaponOverlaps(e,x,0,1,50),'impact immunity');
  clock=at+.5;drawShadowBoss(e);check(shadowWeaponOverlaps(e,x,0,1,50)&&!shadowWeaponOverlaps(e,x+500,0,-1,50),'counter geometry');
  dir=1;nextAttack=0;act='';const roll=playerAttackRoll;playerAttackRoll=()=>({damage:20,crit:false});const health=e.hp;combatAttack();playerAttackRoll=roll;check(e.hp<health,'combat damage');
  clock=at+3.4;check(!shadowWeaponOverlaps(e,x,0,1,50),'recovery immunity');
  e.hp=e.max*.75+1;clock=e.nextAttack+.01;updateEnemies(0);
  check(e.shadowSlam.kind==='single','single slam above threshold');
  e.hp=e.max*.75;clock=e.nextAttack+.01;updateEnemies(0);
  const first=e.shadowSlam;check(first.kind==='double-first','double slam at exactly 75%');
  drawShadowBoss(e);clock=first.at+.01;x=e.x;y=0;const preCombo=hp;shadowLocalImpact();
  check(hp<preCombo,'first fist damages');
  clock=first.at+.3;check(!shadowWeaponOverlaps(e,x,y,1,100),'no counter between slams');
  clock=e.nextAttack+.01;x+=100;updateEnemies(0);
  const second=e.shadowSlam;check(second.kind==='double-second'&&second.side===-first.side&&second.id!==first.id&&e.x===x,'opposite hand retargets');
  clock=second.at+.01;const between=hp;shadowLocalImpact();check(hp<between,'second independent hit');drawShadowBoss(e);
  clock=second.at+.5;check(shadowWeaponOverlaps(e,x,y,1,100),'counter after second hit');
  for(const startX of [140,WORLD_WIDTH-140]){
    x=startX;clock=e.nextAttack+.01;updateEnemies(0);const swipe=e.shadowSlam;
    check(swipe.kind==='swipe'&&shadowPhase(e)==='drag','low claw cue');drawShadowBoss(e);
    const preSwipe=hp;x=shadowClawX(swipe,clock);shadowLocalImpact();check(hp===preSwipe,'harmless windup');
    clock=swipe.at+.8;drawShadowBoss(e);const center=shadowClawX(swipe,clock);
    check(Math.abs(center-WORLD_WIDTH/2)<1&&swipe.side===Math.sign(WORLD_WIDTH/2-startX),'sweep crosses bridge from target side');
    x=center+150;shadowLocalImpact();check(hp===preSwipe,'outside moving claw');
    x=center;y=100;shadowLocalImpact();check(hp===preSwipe,'jump clears claw');
    y=0;shadowLocalImpact();const swept=hp;shadowLocalImpact();check(swept<preSwipe&&hp===swept,'sweep hits once');
    clock=e.nextAttack+.01;updateEnemies(0);check(e.shadowSlam.kind==='double-first','rotation repeats');
    clock=e.nextAttack+.01;updateEnemies(0);
  }
  e.hp=0;finishEnemyKill(e);raidTick();clock+=2;raidTick();check(raidCanAdvance(),'victory exit');x=raidExitPosition();raidAdvance();check(currentBiome===0,'hub return');
  return 'Entered from Golem, decoded assets, rendered poses, dodged horizontally and vertically, single impact, counterattacks, 75% double slam, bidirectional swipe, immunity, victory and exit verified';
 })()`);
 console.log(result);
}finally{await game.stop();game.removeProfile()}
