const {app}=require('electron');
const fs=require('node:fs'),path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const run=promisify(execFile);
const version=require('./package.json').version;
const root=__dirname, launcher=path.join(root,'Play-Slayer.cmd');
const expected=/^https:\/\/github\.com\/GrantConnor\/Slayer(?:\.git)?\/?$/i;
const marker=process.env.SLAYER_RESTART_MARKER;
const supervised=()=>process.platform==='win32'&&!app.isPackaged&&process.env.SLAYER_LAUNCHER_SUPERVISED==='2'&&typeof marker==='string'&&path.isAbsolute(marker)&&fs.existsSync(path.dirname(marker));
function log(message){try{const dir=path.join(process.env.LOCALAPPDATA||app.getPath('userData'),'Slayer Hub','Logs');fs.mkdirSync(dir,{recursive:true});fs.appendFileSync(path.join(dir,'Updater.log'),new Date().toISOString()+' '+message+'\n');}catch(e){console.error(e.message);}}
function setupUpdater(win){
 let checking=false,ready=false,restarting=false,deadline=0,poll=null,countdown=null,label='',remoteRevision='',retryAfter=0;
 const stopCountdown=()=>{clearInterval(countdown);countdown=null;deadline=0;};
 const showCountdown=()=>{const left=Math.max(0,Math.ceil((deadline-Date.now())/1000));send('Game will restart and update in 5 minutes · '+Math.floor(left/60)+':'+String(left%60).padStart(2,'0')+' remaining',true);if(left===0){stopCountdown();restart();}};
 function schedule(){if(deadline||restarting)return;deadline=Date.now()+300000;log('Countdown scheduled for '+remoteRevision);showCountdown();countdown=setInterval(showCountdown,1000);}
 function start(){if(poll)return;void check();poll=setInterval(()=>{if(!deadline&&!restarting)void check();},60000);}
 function cancelRestart(reason='Saving was not confirmed'){restarting=false;ready=false;retryAfter=Date.now()+300000;stopCountdown();log('Restart canceled: '+reason);send('Automatic restart canceled: '+reason+'. Game remains open.');}
 win.on('closed',()=>{clearInterval(poll);stopCountdown();});
 const send=(message,canRestart=false)=>{if(!win.isDestroyed())win.webContents.send('update-status',{message,canRestart});};
 const git=(args)=>run('git',args,{cwd:root,windowsHide:true,timeout:45000,maxBuffer:1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'}}).then(r=>r.stdout.trim());
 async function check(interactive=false){
  if(checking||deadline||restarting||(!interactive&&Date.now()<retryAfter))return;checking=true;ready=false;
  try{
   if(interactive)send('Installed Alpha '+version+' · Checking GitHub…');
   label='Installed Alpha '+version;
   if(!supervised()||!fs.existsSync(launcher)){send(label+' · Close and reopen using the latest Play-Slayer.cmd launcher.');log('Unsupported launcher session');return;}
   if(process.env.SLAYER_AUTO_UPDATE_BLOCKED==='1'){send(label+' · Previous update failed; reopen the launcher to retry.');return;}
   if(!expected.test(await git(['remote','get-url','origin']))||await git(['branch','--show-current'])!=='main'){send(label+' · Launch from a clean GrantConnor/Slayer checkout on main.');return;}
   if(await git(['status','--porcelain','--untracked-files=no'])){send(label+' · Local changes prevent automatic updates.');return;}
   const head=await git(['rev-parse','HEAD']);
   await git(['-c','http.lowSpeedLimit=1000','-c','http.lowSpeedTime=20','fetch','--no-tags','origin','refs/heads/main']);
   const remote=await git(['rev-parse','FETCH_HEAD']);
   if(!/^[a-f0-9]{40}$/i.test(remote))throw Error('No remote revision');
   log('Checked local='+head+' remote='+remote);if(head===remote){send(label+' · Up to date.');return;}
   try{await git(['merge-base','--is-ancestor',head,remote]);}catch(e){send(label+' · Local branch cannot fast-forward; automatic update skipped.');return;}
   const latest=JSON.parse(await git(['show',remote+':package.json'])).version;
   if(!/^\d+\.\d+\.\d+$/.test(latest))throw Error('Invalid remote version');
   label+=' · Latest Alpha '+latest;
   remoteRevision=remote;ready=supervised();
   send(label+' · New revision available.',ready);
   if(ready)schedule();
  }catch(e){send('Installed Alpha '+version+' · Unable to verify GitHub updates. Reopen using Play-Slayer.cmd.');log('Update check failed: '+e.message);}
  finally{checking=false;}
 }
 function restart(){if(!ready||restarting||!supervised())return;stopCountdown();restarting=true;log('Requesting final save');send('Saving and restarting for update…');win.close();}
 function installOnClose(){
  if(!restarting||!supervised())return false;
  try{fs.writeFileSync(marker,remoteRevision+'\n',{flag:'wx',flush:true});log('Saved restart marker for '+remoteRevision);restarting=false;return true;}catch(e){cancelRestart('Could not write launcher restart request');log(e.message);return false;}
 }
 return {check,start,restart,installOnClose,cancelRestart,isRestarting:()=>restarting};
}
module.exports={setupUpdater};
