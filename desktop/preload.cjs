const {contextBridge,ipcRenderer}=require('electron')
contextBridge.exposeInMainWorld('workflow',{request:request=>ipcRenderer.invoke('wf:local',request)})
