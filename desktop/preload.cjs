const {contextBridge,ipcRenderer}=require('electron')
contextBridge.exposeInMainWorld('workflow',{
  request:request=>ipcRenderer.invoke('wf:local',request),
  onProgress(callback) {
    const listener=(_event,data)=>callback(data)
    ipcRenderer.on('wf:progress',listener)
    return ()=>{ipcRenderer.removeListener('wf:progress',listener)}
  }
})
