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
  const part=drawShadowPart,arm='arm-'+(e.shadowSlam.side<0?'left':'right')+'-';
  function shownAt(offset){
    const parts=[]; drawShadowPart=(name,...args)=>{parts.push(name);part(name,...args)};
    try{clock=at+offset;drawShadowBoss(e);return parts}finally{drawShadowPart=part}
  }
  check(shownAt(-.18).includes(arm+'raised'),'hold until final 175ms');
  check(shownAt(-.17).includes(arm+'reach'),'fast downswing');
  check(shownAt(0).includes(arm+'slam'),'contact at scheduled impact');
  clock=at+.03;x=e.x+shadowFist(e).halfWidth+30;const before=hp;shadowLocalImpact();check(hp===before,'horizontal dodge');
  x=e.x;y=85;shadowLocalImpact();check(hp===before,'vertical dodge');
  y=0;e.damage=4;shadowLocalImpact();const after=hp;shadowLocalImpact();check(before>after&&after===hp,'single impact');
  check(!shadowWeaponOverlaps(e,x,0,1,50),'impact immunity');
  clock=at+.5;drawShadowBoss(e);check(shadowWeaponOverlaps(e,x,0,1,50)&&!shadowWeaponOverlaps(e,x+500,0,-1,50),'counter geometry');
  dir=1;nextAttack=0;act='';const roll=playerAttackRoll;playerAttackRoll=()=>({damage:20,crit:false});const health=e.hp;combatAttack();playerAttackRoll=roll;check(e.hp<health,'combat damage');
  clock=at+3.4;check(!shadowWeaponOverlaps(e,x,0,1,50),'recovery immunity');
  e.hp=0;finishEnemyKill(e);raidTick();clock+=2;raidTick();check(raidCanAdvance(),'victory exit');x=raidExitPosition();raidAdvance();check(currentBiome===0,'hub return');
  return 'Entered from Golem, decoded assets, rendered poses, dodged horizontally and vertically, single impact, counterattack, immunity, victory and exit verified';
 })()`);
 console.log(result);
}finally{await game.stop();game.removeProfile()}
