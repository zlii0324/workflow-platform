// The local endpoint belongs to the application. Individual tool calls, reviews
// and duplicate-request checks belong to the workspace that started them.
const fs=require('node:fs')
const path=require('node:path')
const {randomUUID}=require('node:crypto')
const {tools,createTools}=require('./mcp-tools.cjs')
const {startMcp,writePrivate}=require('./mcp-transport.cjs')
const {registerV1}=require('./opencode-config.cjs')

function createMcp({data,root,python,publish,refresh,home}){
  const folder=path.resolve(data,'opencode')
  const descriptor=path.join(folder,'connection.json')
  const catalog=path.join(folder,'tools.json'),disabled=path.join(folder,'disabled')
  const command=[python,'-I','-S','-B','-X','utf8',path.resolve(root,'client','engine','mcp_stdio.py'),descriptor]
  const connection={type:'local',command}
  const v1={mcp:{workflowstudio:{...connection,enabled:true,timeout:3600000}}}
  const v2={mcp:{servers:{workflowstudio:{...connection,codemode:false,protocol:'legacy',
    timeout:{startup:30000,catalog:30000,execution:3600000}}}}}
  let pending,server,access,account,changing=false,status={enabled:false}

  function review(info,signal){
    if(!server||pending||signal.aborted)return false
    return new Promise(resolve=>{
      const id=randomUUID()
      const timer=setTimeout(cancel,10*60*1000)
      timer.unref()
      function cancel(){finish(false)}
      function finish(approved){
        if(pending?.id!==id)return
        pending=null
        clearTimeout(timer)
        signal.removeEventListener('abort',cancel)
        resolve(approved&&!!server&&!signal.aborted)
        publish(null)
      }
      pending={id,finish}
      signal.addEventListener('abort',cancel,{once:true})
      try{publish({...info,id})}catch{cancel()}
    })
  }
  function bind(next){
    account?.controller.abort()
    access=next
    account=access&&server?{controller:new AbortController(),call:createTools({access,review,refresh})}:null
  }
  async function call(name,args,signal){
    const active=account
    if(!active)throw Object.assign(Error('OpenCode 已连接，请在工作流平台登录后访问账号资源。'),{code:'AUTH_REQUIRED'})
    const scoped=AbortSignal.any([signal,active.controller.signal])
    const result=await active.call(name,args,scoped)
    scoped.throwIfAborted()
    return result
  }
  function close(){
    server?.close()
    server=null
    bind(access)
    status={enabled:false}
  }
  async function start(){
    if(server||fs.existsSync(disabled))return
    try{
      server=await startMcp({descriptor,tools,call})
      writePrivate(catalog,JSON.stringify({tools}))
      bind(access)
      status={enabled:true,v1,v2,...registerV1(v1.mcp.workflowstudio,home)}
    }catch{
      close()
      status={enabled:false,message:'OpenCode 接入启动失败，请检查本机数据目录权限后重试。'}
    }
  }
  async function request(req){
    if(req.action==='mcpDecision'){
      if(!pending||pending.id!==req.id)return {ok:false,error:'请求已结束，请重新检查连接。'}
      pending.finish(req.approved===true)
      return {ok:true,data:true}
    }
    if(changing)return {ok:false,code:'BUSY',error:'正在更新 OpenCode 接入。'}
    if(req.action==='mcpStatus')return {ok:true,data:status}
    changing=true
    try{
      if(req.action==='mcpDisable'){
        writePrivate(disabled,'1')
        close()
        fs.rmSync(catalog,{force:true})
      }else if(req.action==='mcpEnable'){
        fs.rmSync(disabled,{force:true})
        await start()
      }else return {ok:false,error:'未知的 OpenCode 操作。'}
      return {ok:true,data:status}
    }catch{
      return {ok:false,error:'无法更新 OpenCode 接入，请检查本机数据目录权限。'}
    }finally{changing=false}
  }
  return {start,bind,request,close,cancelReview:()=>pending?.finish(false)}
}
module.exports={createMcp}
