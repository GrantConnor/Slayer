const {app,BrowserWindow,Menu,ipcMain,dialog,protocol,net,screen}=require('electron');
const path=require('node:path'),fs=require('node:fs');
const {pathToFileURL}=require('node:url');
const {setupUpdater}=require('./updater');
protocol.registerSchemesAsPrivileged([{scheme:'slayer',privileges:{standard:true,secure:true,supportFetchAPI:true,stream:true}}]);
const RAID_ASSET_FILES=new Set(["assets/blighted-shadow/encounter.js","assets/blighted-shadow/rig.json","auto-seller-3000.png","jungle-entrance.png","temple-entrance.png","entrance-hall.png","the-descent.png","the-descent-platform.png","wallowing-depths.png","tree-sentinel-png.png","mossy-golem.png","mossy-crystal.gif","mossy-rock.png","dungeon-mob.png","root-attack.gif"]);
function serveGame(request){
  try {
    const url=new URL(request.url);
    if(url.hostname!=='game'||url.username||url.password||url.port||request.method!=='GET')return new Response(null,{status:403});
    const name=decodeURIComponent(url.pathname).slice(1);
    if(!RAID_ASSET_FILES.has(name)&&name!=='Slayer.html'&&name!=='Loading.gif'&&name!=='multiplayer-client.js'&&name!=='trading.js'&&name!=='player-rig.js'&&!/^netcode\/(result|party-client)\.js$/.test(name)&&name!=='assets/smash-ground.gif'&&!/^assets\/music\/(sea-shanty-2|al-kharid|newbie-melody|morytania|mirror-b|parade|crystal-sword)\.mp3$/.test(name)&&!/^assets\/[a-z0-9/.-]+\.(png|webp)$/.test(name))return new Response(null,{status:404});
    if(name.split('/').some(part=>!part||part==='.'||part==='..'))return new Response(null,{status:403});
    const target=path.resolve(__dirname,name);
    if(!target.startsWith(path.resolve(__dirname)+path.sep))return new Response(null,{status:403});
    return net.fetch(pathToFileURL(target).href);
  }catch(e){return new Response(null,{status:400});}
}

// Every file the game cannot load is logged, so a missing asset shows up in session.log.
async function serveLogged(request){
  let response;
  try{response=await serveGame(request);}
  catch(e){logError('[file] '+request.url+' failed: '+e.message);return new Response(null,{status:404});}
  if(!response.ok)logError('[file] '+request.url+' returned '+response.status);
  return response;
}
function logError(message){try{appendSessionLog(message);}catch(err){console.error('Session log write failed:',err.message);}}

app.commandLine.appendSwitch('disable-renderer-backgrounding');app.commandLine.appendSwitch('disable-background-timer-throttling');app.setName('Slayer Hub');
// Development only: SLAYER_PROFILE=2 runs a second copy with its own saves, settings and single-instance lock.
const profile=app.isPackaged?'':(process.env.SLAYER_PROFILE||'');
if(profile&&!/^[A-Za-z0-9]{1,16}$/.test(profile))throw Error('SLAYER_PROFILE must be 1-16 letters or digits, got: '+profile);
// Development only: SLAYER_SIGNALING_URL sends party play to another signaling server, such as a local `wrangler dev` (npm run party).
const signalingUrl=app.isPackaged?'':(process.env.SLAYER_SIGNALING_URL||'');
if(signalingUrl&&!['http:','https:'].includes(new URL(signalingUrl).protocol))throw Error('SLAYER_SIGNALING_URL must be an http(s) URL, got: '+signalingUrl);
// Development only: SLAYER_TILE=i/n places this window in slot i of n on the main screen (two side by side, up to four in a 2x2 grid).
const tile=app.isPackaged?'':(process.env.SLAYER_TILE||'');
if(tile&&!/^[1-4]\/[1-4]$/.test(tile))throw Error('SLAYER_TILE must look like 1/2 (slot/count, up to 4), got: '+tile);
const dataRoot=path.join(app.getPath('appData'),profile?'Slayer Hub-profile-'+profile:'Slayer Hub');
if(profile)app.setPath('userData',dataRoot);
const dir=path.join(dataRoot,'saves'),file=path.join(dir,'character.json'),backup=file+'.bak';
// Session messages are disposable history, never character-save data.
const SESSION_LOG_LIMIT=10*1024*1024, SESSION_LOG_ENTRY_LIMIT=16*1024;
const sessionLogDir=path.join(dataRoot,'logs'),sessionLogFile=path.join(sessionLogDir,'session.log');
function trimSessionLog(buffer,limit=SESSION_LOG_LIMIT){if(buffer.length<=limit)return buffer;const start=buffer.length-limit;if(buffer[start-1]===10)return buffer.subarray(start);const boundary=buffer.indexOf(10,start);return boundary<0?Buffer.alloc(0):buffer.subarray(boundary+1);}
function appendSessionLog(message){if(typeof message!=='string')return;const clean=message.replace(/[\r\n\u0000]/g,' ');const line=Buffer.from(new Date().toISOString()+' '+clean+'\n','utf8');if(line.length>SESSION_LOG_ENTRY_LIMIT)return;fs.mkdirSync(sessionLogDir,{recursive:true});let size=0;try{size=fs.statSync(sessionLogFile).size;}catch(e){if(e.code!=='ENOENT')throw e;}if(size+line.length<=SESSION_LOG_LIMIT){fs.appendFileSync(sessionLogFile,line);return;}const fd=fs.openSync(sessionLogFile,'r');let old;try{const length=Math.min(size,SESSION_LOG_LIMIT);old=Buffer.alloc(length);const n=fs.readSync(fd,old,0,length,size-length);old=old.subarray(0,n);if(size>length){const boundary=old.indexOf(10);old=boundary<0?Buffer.alloc(0):old.subarray(boundary+1);}}finally{fs.closeSync(fd);}const retained=trimSessionLog(Buffer.concat([old,line]));const tmp=sessionLogFile+'.tmp';fs.writeFileSync(tmp,retained,{flush:true});fs.renameSync(tmp,sessionLogFile);}
const damageLogFile=path.join(sessionLogDir,'damage.log'),damageLogLimit=10*1024*1024;
function appendDamageLog(event){
  if(!event||typeof event!=='object'||Array.isArray(event))return;
  const line=Buffer.from(JSON.stringify({...event,time:new Date().toISOString()})+'\n','utf8');
  if(line.length>16384)return;
  fs.mkdirSync(sessionLogDir,{recursive:true});
  let size=0;try{size=fs.statSync(damageLogFile).size;}catch(e){if(e.code!=='ENOENT')throw e;}
  if(size+line.length>damageLogLimit){const previous=damageLogFile+'.1';try{fs.unlinkSync(previous);}catch(e){if(e.code!=='ENOENT')throw e;}fs.renameSync(damageLogFile,previous);}
  fs.appendFileSync(damageLogFile,line);
}
function read(p){const d=JSON.parse(fs.readFileSync(p,'utf8'));if(d.version!==1||!Array.isArray(d.inventory)||!Array.isArray(d.bank)||!Array.isArray(d.baseStats)||!d.equipment||!Number.isFinite(d.xp))throw Error('Invalid save');return d;}
function load(){for(const p of [file,backup])try{return {data:read(p)}}catch(e){}return {data:null, damaged:fs.existsSync(file)||fs.existsSync(backup)};}
// Saves run one at a time, in arrival order, off the main thread's blocking path:
// an fsync can take 100+ ms and must not freeze the game or the window.
async function readAsync(p){const d=JSON.parse(await fs.promises.readFile(p,'utf8'));if(d.version!==1||!Array.isArray(d.inventory)||!Array.isArray(d.bank)||!Array.isArray(d.baseStats)||!d.equipment||!Number.isFinite(d.xp))throw Error('Invalid save');return d;}
async function writeNow(data){try{if(!data||data.version!==1)throw Error('Invalid data');await fs.promises.mkdir(dir,{recursive:true});const tmp=file+'.tmp';await fs.promises.writeFile(tmp,JSON.stringify(data,null,2),{flush:true});try{await readAsync(file);await fs.promises.copyFile(file,backup)}catch(e){}await fs.promises.rename(tmp,file);return {ok:true}}catch(e){return {ok:false,error:e.message}}}
let saveQueue=Promise.resolve();
function write(data){const result=saveQueue.then(()=>writeNow(data));saveQueue=result;return result;}
if(!app.requestSingleInstanceLock())app.quit();else app.whenReady().then(()=>{protocol.handle('slayer',serveLogged);Menu.setApplicationMenu(null);const win=new BrowserWindow({title:'Slayer Hub — Alpha '+require('./package.json').version,width:1440,height:900,minWidth:960,minHeight:600,show:false,resizable:true,backgroundColor:'#101010',webPreferences:{preload:path.join(__dirname,'preload.js'),backgroundThrottling:false,contextIsolation:true,nodeIntegration:false,sandbox:true}});win.webContents.on('render-process-gone',(_e,d)=>logError('[renderer crashed] '+d.reason+', exit code '+d.exitCode));const splash=new BrowserWindow({width:1440,height:900,minWidth:960,minHeight:600,resizable:true,backgroundColor:'#0e0e0e',title:'Slayer Hub — Loading',webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});if(tile){const [slot,count]=tile.split('/').map(Number),area=screen.getPrimaryDisplay().workArea,rows=count>2?2:1,width=Math.floor(area.width/2),height=Math.floor(area.height/rows);splash.setBounds({x:area.x+((slot-1)%2)*width,y:area.y+Math.floor((slot-1)/2)*height,width,height});}splash.loadFile(path.join(__dirname,'Splash.html'));const updates=setupUpdater(win);if(profile)win.on('page-title-updated',(e,title)=>{e.preventDefault();win.setTitle(title+' [profile '+profile+']');});ipcMain.on('app-version',e=>{e.returnValue=e.sender===win.webContents?require('./package.json').version:null});ipcMain.on('signaling-url',e=>{e.returnValue=e.sender===win.webContents?signalingUrl:null});ipcMain.on('session-log-append',(e,message)=>{if(e.sender!==win.webContents)return;try{appendSessionLog(message);}catch(err){console.error('Session log write failed:',err.message);}});ipcMain.on('damage-log-append',(e,event)=>{if(e.sender!==win.webContents)return;try{appendDamageLog(event);}catch(err){console.error('Damage log write failed:',err.message);}});ipcMain.on('update-check',e=>{if(e.sender===win.webContents)updates.check(true)});ipcMain.on('update-restart',e=>{if(e.sender===win.webContents)updates.restart()});let shown=false;function reveal(){if(shown||win.isDestroyed())return;shown=true;if(!splash.isDestroyed()){win.setBounds(splash.getBounds());if(splash.isMaximized())win.maximize();splash.destroy();}win.show();}ipcMain.on('game-ready',e=>{if(e.sender===win.webContents){reveal();updates.start()}});splash.on('closed',()=>{if(!shown&&!win.isDestroyed())win.destroy()});win.webContents.on('did-fail-load',()=>reveal());setTimeout(reveal,90000);let closing=false,allow=false,timer,saveSerial=0,closeSaveSerial=0;ipcMain.on('save-load',e=>{e.returnValue=e.sender===win.webContents?load():{data:null}});function queueSave(e,d){if(e.sender!==win.webContents)return Promise.resolve({ok:false});return write(d).then(result=>{if(result.ok)saveSerial++;return result;});}
// Sync form: the renderer waits for this save to reach disk (name prompt, final save on close).
ipcMain.on('save-write',(e,d)=>{queueSave(e,d).then(result=>{e.returnValue=result;});});
ipcMain.handle('save-write-async',(e,d)=>queueSave(e,d));async function finish(saved=false){clearTimeout(timer);if(updates.isRestarting()){if(!saved||!await updates.installOnClose()){closing=false;return;}}allow=true;win.close()}ipcMain.on('save-close-done',(e,saved)=>{if(e.sender===win.webContents&&closing){const confirmed=saved===true&&saveSerial>closeSaveSerial;if(!confirmed&&updates.isRestarting()){clearTimeout(timer);closing=false;updates.cancelRestart();return;}if(!confirmed){clearTimeout(timer);closing=false;const choice=dialog.showMessageBoxSync(win,{type:'warning',message:'The final save failed. Close anyway?',buttons:['Keep open','Close anyway'],defaultId:0,cancelId:0});if(choice===1)finish(false);return;}finish(true)}});win.on('close',e=>{if(allow)return;e.preventDefault();if(closing)return;closing=true;closeSaveSerial=saveSerial;win.webContents.send('save-close');timer=setTimeout(()=>{closing=false;if(updates.isRestarting()){updates.cancelRestart();return;}const choice=dialog.showMessageBoxSync(win,{type:'warning',message:'The game did not confirm saving. Close anyway?',buttons:['Keep open','Close anyway'],defaultId:0,cancelId:0});if(choice===1)finish()},15000)});win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',e=>e.preventDefault());win.webContents.on('before-input-event',(e,input)=>{if(input.type==='keyDown'&&input.key==='F11'){win.setFullScreen(!win.isFullScreen());e.preventDefault();}});win.loadURL('slayer://game/Slayer.html');});app.on('window-all-closed',()=>app.quit());
