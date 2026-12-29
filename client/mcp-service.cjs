// A lease is tied to the logged-in workspace. Neither model keys nor login
// tokens are ever copied to OpenCode, the renderer or the stdio command.
const {createHash,randomUUID}=require('node:crypto')
const path=require('node:path')
const {tools,createTools}=require('./mcp-tools.cjs')
const {startMcp}=require('./mcp-transport.cjs')

async function openMcp({dir,data,root,python,access,publish,refresh}){
  const account=createHash('sha256').update(dir).digest('hex').slice(0,32)
  const descriptor=path.resolve(data,'opencode',account,'session.json')
  const command=[python,'-I','-S','-B','-X','utf8',path.resolve(root,'client','engine','mcp_stdio.py'),descriptor]
  const connection={type:'local',command}
  const status={enabled:true,
    v1:{mcp:{workflowstudio:{...connection,enabled:true,timeout:3600000}}},
    v2:{mcp:{servers:{workflowstudio:{...connection,codemode:false,protocol:'legacy',
      timeout:{startup:30000,catalog:30000,execution:3600000}}}}}}
  let pending,closed=false
  function review(info,signal){
    if(closed||pending||signal.aborted)return false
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
        resolve(approved&&!closed&&!signal.aborted)
        publish(null)
      }
      pending={id,finish}
      signal.addEventListener('abort',cancel,{once:true})
      try{publish({...info,id})}catch{cancel()}
    })
  }
  const server=await startMcp({descriptor,tools,call:createTools({access,review,refresh})})
  return {status,
    decide(id,approved){
      if(!pending||pending.id!==id||closed)return false
      pending.finish(approved===true)
      return true
    },
    close(){
      closed=true
      pending?.finish(false)
      server.close()
    }}
}
module.exports={openMcp}
