const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('slayerSave',{ready:()=>ipcRenderer.send("game-ready"),load:()=>ipcRenderer.sendSync('save-load'),write:data=>ipcRenderer.sendSync('save-write',data),writeAsync:data=>ipcRenderer.invoke('save-write-async',data),onClose:fn=>ipcRenderer.on('save-close',()=>{let saved=false;try{saved=fn()===true}finally{ipcRenderer.send('save-close-done',saved)}})});

contextBridge.exposeInMainWorld('slayerUpdates',{check:()=>ipcRenderer.send('update-check'),restart:()=>ipcRenderer.send('update-restart'),onStatus:fn=>ipcRenderer.on('update-status',(_e,status)=>fn(status))});

contextBridge.exposeInMainWorld('slayerSessionLog',{append:message=>ipcRenderer.send('session-log-append',message)});

contextBridge.exposeInMainWorld('slayerApp',{version:ipcRenderer.sendSync('app-version'),signalingUrl:ipcRenderer.sendSync('signaling-url')||null});

contextBridge.exposeInMainWorld('slayerDamageLog',{append:event=>ipcRenderer.send('damage-log-append',event)});
