const {app,shell}=require('electron');
const fs=require('node:fs'),path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const run=promisify(execFile);
const version=require('./package.json').version;
const root=__dirname, launcher=path.join(root,'Play-Slayer.cmd');
const expected=/^https:\/\/github\.com\/GrantConnor\/Slayer(?:\.git)?\/?$/i;
function setupUpdater(win){
 let checking=false,ready=false,restarting=false,deadline=0,poll=null,countdown=null,label='';
 const stopCountdown=()=>{clearInterval(countdown);countdown=null;deadline=0;};
 const showCountdown=()=>{const left=Math.max(0,Math.ceil((deadline-Date.now())/1000));send('available','Game will restart and update in 5 minutes · '+Math.floor(left/60)+':'+String(left%60).padStart(2,'0')+' remaining',true);if(left===0){stopCountdown();restart();}};
 function schedule(){if(deadline||restarting)return;deadline=Date.now()+300000;showCountdown();countdown=setInterval(showCountdown,1000);}
 function start(){if(poll)return;void check();poll=setInterval(()=>{if(!deadline&&!restarting)void check();},60000);}
 function cancelRestart(){restarting=false;ready=false;stopCountdown();send('error','Automatic restart canceled because saving was not confirmed. The game remains open.');}
 win.on('closed',()=>{clearInterval(poll);stopCountdown();});
 const send=(state,message,canRestart=false)=>{if(!win.isDestroyed())win.webContents.send('update-status',{state,message,canRestart});};
 const git=(args)=>run('git',args,{cwd:root,windowsHide:true,timeout:45000,maxBuffer:1024*1024,env:{...process.env,GIT_TERMINAL_PROMPT:'0',GCM_INTERACTIVE:'never'}}).then(r=>r.stdout.trim());
 async function check(interactive=false){
  if(checking||deadline||restarting)return;checking=true;ready=false;
  try{
   if(interactive)send('checking','Installed Alpha '+version+' · Checking GitHub…');
   label='Installed Alpha '+version;
   if(app.isPackaged||!fs.existsSync(launcher)){send('blocked',label+' · Switch to the public GitHub launcher for updates.');return;}
   if(!expected.test(await git(['remote','get-url','origin']))||await git(['branch','--show-current'])!=='main'){send('blocked',label+' · Launch from a clean GrantConnor/Slayer checkout on main.');return;}
   if(await git(['status','--porcelain','--untracked-files=no'])){send('blocked',label+' · Local changes prevent automatic updates.');return;}
   const head=await git(['rev-parse','HEAD']);
   await git(['fetch','--no-tags','origin','refs/heads/main']);
   const remote=await git(['rev-parse','FETCH_HEAD']);
   if(!/^[a-f0-9]{40}$/i.test(remote))throw Error('No remote revision');
   if(head===remote){send('current',label+' · Up to date.');return;}
   try{await git(['merge-base','--is-ancestor',head,remote]);}catch(e){send('blocked',label+' · Local branch cannot fast-forward; automatic update skipped.');return;}
   const latest=JSON.parse(await git(['show',remote+':package.json'])).version;
   if(!/^\d+\.\d+\.\d+$/.test(latest))throw Error('Invalid remote version');
   label+=' · Latest Alpha '+latest;
   ready=process.platform==='win32';
   send('available',label+' · New revision available.',ready);
   if(ready)schedule();
  }catch(e){send('error','Installed Alpha '+version+' · Unable to verify GitHub updates. Reopen using Play-Slayer.cmd.');console.error('Update check:',e.message);}
  finally{checking=false;}
 }
 function restart(){if(!ready||restarting||app.isPackaged||process.platform!=='win32')return;stopCountdown();restarting=true;send('restarting','Saving and restarting for update…');win.close();}
 async function installOnClose(){
  if(!restarting)return false;
  let helper;
  try{
   const os=require('node:os');
   helper=path.join(os.tmpdir(),'Slayer-restart-'+process.pid+'-'+Date.now()+'.cmd');
   const command='@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\necho Waiting for Slayer Hub to close...\r\npowershell.exe -NoProfile -Command "Wait-Process -Id '+process.pid+' -ErrorAction SilentlyContinue"\r\ncd /d "'+root.replace(/%/g,'%%')+'" || exit /b 1\r\ncall Play-Slayer.cmd\r\nif errorlevel 1 pause\r\ndel "%~f0"\r\n';
   fs.writeFileSync(helper,command,{flag:'wx'});
   const error=await shell.openPath(helper);
   if(error)throw Error(error);
   restarting=false;
   return true;
  }catch(e){if(helper)try{fs.unlinkSync(helper)}catch(_){}console.error('Restart failed:',e);cancelRestart();send('error','Could not open restart launcher: '+e.message+'. Game remains open.');return false;}
 }
 return {check,start,restart,installOnClose,cancelRestart,isRestarting:()=>restarting};
}
module.exports={setupUpdater};
