const {app}=require('electron');
const fs=require('node:fs'),path=require('node:path');
const {execFile,spawn}=require('node:child_process');
const {promisify}=require('node:util');
const run=promisify(execFile);
const version=require('./package.json').version;
const root=__dirname, launcher=path.join(root,'Play-Slayer.cmd');
const expected=/^https:\/\/github\.com\/GrantConnor\/Slayer(?:\.git)?\/?$/i;
function setupUpdater(win){
 let checking=false,ready=false,restarting=false,deadline=0,poll=null,countdown=null,label='';
 const stopCountdown=()=>{clearInterval(countdown);countdown=null;deadline=0;};
 const showCountdown=()=>{const left=Math.max(0,Math.ceil((deadline-Date.now())/1000));send('Game will restart and update in 5 minutes · '+Math.floor(left/60)+':'+String(left%60).padStart(2,'0')+' remaining',true);if(left===0){stopCountdown();restart();}};
 function schedule(){if(deadline||restarting)return;deadline=Date.now()+300000;showCountdown();countdown=setInterval(showCountdown,1000);}
 function start(){if(poll)return;void check();poll=setInterval(()=>{if(!deadline&&!restarting)void check();},60000);}
 function cancelRestart(){restarting=false;ready=false;stopCountdown();send('Automatic restart canceled because saving was not confirmed. The game remains open.');}
 win.on('closed',()=>{clearInterval(poll);stopCountdown();});
 const send=(message,canRestart=false)=>{if(!win.isDestroyed())win.webContents.send('update-status',{message,canRestart});};
 const git=(args)=>run('git',args,{cwd:root,windowsHide:true,timeout:45000,maxBuffer:1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'}}).then(r=>r.stdout.trim());
 async function check(interactive=false){
  if(checking||deadline||restarting)return;checking=true;ready=false;
  try{
   if(interactive)send('Installed Alpha '+version+' · Checking GitHub…');
   const response=await fetch('https://raw.githubusercontent.com/GrantConnor/Slayer/main/package.json',{signal:AbortSignal.timeout(15000),cache:'no-store'});
   if(!response.ok)throw Error('GitHub returned '+response.status);
   const latest=(await response.json()).version;
   if(!/^\d+\.\d+\.\d+$/.test(latest))throw Error('Invalid remote version');
   label='Installed Alpha '+version+' · Latest Alpha '+latest;
   if(app.isPackaged||!fs.existsSync(launcher)){send(label+' · Switch to the public GitHub launcher for updates.');return;}
   if(!expected.test(await git(['remote','get-url','origin']))||await git(['branch','--show-current'])!=='main'){send(label+' · Launch from a clean GrantConnor/Slayer checkout on main.');return;}
   if(await git(['status','--porcelain','--untracked-files=no'])){send(label+' · Local changes prevent automatic updates.');return;}
   const head=await git(['rev-parse','HEAD']);
   const remote=(await git(['ls-remote','origin','refs/heads/main'])).split(/\s+/)[0];
   if(!/^[a-f0-9]{40}$/i.test(remote))throw Error('No remote revision');
   const v=version.split('.').map(Number),l=latest.split('.').map(Number);const first=l.findIndex((n,i)=>n!==v[i]);ready=head!==remote&&first!==-1&&l[first]>v[first]&&process.platform==='win32';
   send(label+(ready?' · New version available.':' · No newer version available.'),ready);if(ready)schedule();
  }catch(e){send('Installed Alpha '+version+' · Unable to verify GitHub updates. Reopen using Play-Slayer.cmd.');console.error('Update check:',e.message);}
  finally{checking=false;}
 }
 function restart(){if(!ready||restarting||app.isPackaged||process.platform!=='win32')return;stopCountdown();restarting=true;send('Saving and restarting for update…');win.close();}
 function installOnClose(){
  if(!restarting)return false;
  restarting=false;
  try{
   const ps="Start-Sleep -Seconds 2; & (Join-Path $env:SLAYER_UPDATE_ROOT 'Play-Slayer.cmd')";
   const child=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-Command',ps],{cwd:root,detached:true,stdio:'ignore',windowsHide:true,env:{...process.env,SLAYER_UPDATE_ROOT:root}});
   child.on('error',e=>console.error('Restart failed:',e));child.unref();
  }catch(e){console.error('Restart failed:',e);}
  return false;
 }
 return {check,start,restart,installOnClose,cancelRestart,isRestarting:()=>restarting};
}
module.exports={setupUpdater};
