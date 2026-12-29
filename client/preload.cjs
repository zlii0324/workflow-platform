const {contextBridge,ipcRenderer}=require('electron')
function subscribe(channel,callback){
  const listener=(_event,data)=>callback(data)
  ipcRenderer.on(channel,listener)
  return ()=>{ipcRenderer.removeListener(channel,listener)}
}
contextBridge.exposeInMainWorld('workflow',{
  request:request=>ipcRenderer.invoke('wf:local',request),
  onProgress:callback=>subscribe('wf:progress',callback),
  onResidents:callback=>subscribe('wf:residents',callback),
  onCliProgress:callback=>subscribe('wf:cli-progress',callback),
  onMcpReview:callback=>subscribe('wf:mcp-review',callback),
  onMcpRefresh:callback=>subscribe('wf:mcp-refresh',callback),
  onModelProgress:callback=>subscribe('wf:model-progress',callback)
})
