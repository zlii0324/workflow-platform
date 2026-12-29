// One stream per assistant. Background tasks never occupy the foreground run
// pipe. Store only bounded metadata, never parameters, output or provider keys.
const {createInterface}=require('node:readline')
const key=r=>r.uuid+'@'+r.version
const ref=({uuid,version})=>({uuid,version})
const running=job=>!job.endedAt
const codes=new Set(['CONNECTION_REFUSED','DEPENDENCY_MISSING','EXECUTION_ERROR','FILE_ALREADY_EXISTS',
  'FILE_NOT_FOUND','INPUT_VALIDATION_ERROR','INTEGRITY_ERROR','INVALID_ARGUMENT','OUTPUT_VALIDATION_ERROR',
  'PERMISSION_DENIED','PLATFORM_UNSUPPORTED','RESULT_TOO_LARGE','RUNNER_BUSY','SERIALIZATION_ERROR',
  'STEP_FORMAT_ERROR','TIMEOUT','USER_CANCELLED'])
const safeCode=value=>codes.has(value)?value:undefined
const phases=new Set(['preparing','running','waiting','step_success','step_failed','success','failed','timeout','cancelled','heartbeat'])
const allowed=r=>r.status==='ready'&&['local','generated'].includes(r.origin)
function createResidents({launch,confirmStart,confirmStep,publish}){
  let owner,expires=0,epoch=0,closing=false
  const jobs=new Map(),starting=new Set()
  const active=()=>[...jobs.values()].filter(entry=>running(entry.job))
  const visible=dir=>!!owner&&owner===dir&&expires>Date.now()
  function list(dir){
    if(!visible(dir))return []
    return [...jobs.values()].map(e=>structuredClone(e.job)).sort((a,b)=>b.startedAt-a.startedAt)
  }
  function update(entry,event){
    const {job}=entry
    job.updatedAt=Date.now()
    if(event){
      job.events.unshift({at:job.updatedAt,...event})
      job.events.length=Math.min(job.events.length,40)
    }
    if(visible(entry.dir)&&jobs.get(key(job))===entry)publish(list(entry.dir))
  }
  function finish(entry,status,error){
    if(!running(entry.job))return
    entry.job.status=status
    entry.job.endedAt=Date.now()
    if(error)entry.job.error=error
    entry.child=null
    update(entry,{status,name:entry.job.name,error})
    entry.resolve()
  }
  function cancel(entry){
    const {job,child}=entry
    if(!child||job.status==='stopping')return
    job.status='stopping'
    update(entry,{status:'stopping',name:job.name})
    // EOF is also a cancellation signal. The engine owns the worker tree and
    // its temporary directory. Keep waiting for close before allowing restart.
    if(child.stdin.writable)child.stdin.end('{"control":"cancel"}\n')
  }
  function stop(dir,resource){
    const entry=jobs.get(key(resource))
    if(!visible(dir)||!entry)throw Error('找不到本次运行，请刷新列表。')
    cancel(entry)
    return structuredClone(entry.job)
  }
  async function halt(){
    epoch++
    const tasks=active()
    for(const entry of tasks)cancel(entry)
    await Promise.all(tasks.map(entry=>entry.done))
  }
  async function attach(dir,until){
    if(owner!==dir){
      await halt()
      jobs.clear()
    }
    owner=dir
    expires=until
    epoch++
  }
  function detach(dir,keepRunning){
    if(owner!==dir)return
    expires=0
    epoch++
    // A locked session cannot grant a new step permission.
    for(const entry of active())if(!keepRunning||entry.confirming)cancel(entry)
  }
  async function shutdown(){
    closing=true
    await halt()
  }
  function progress(entry,event){
    const {job}=entry
    if(!event||!phases.has(event.status)||job.status==='stopping')return
    const item=entry.known.get(key(event))
    if(!item)return
    const heartbeat=event.status==='heartbeat'
    const status=event.status
    if(!entry.confirming&&['running','waiting','heartbeat'].includes(status))
      job.status=status==='waiting'?'waiting':'running'
    const error=safeCode(event.error_code)
    if(error&&event.node_path?.length===0)entry.error=error
    update(entry,heartbeat?null:{status,name:item.name,error})
  }
  async function confirm(entry,message){
    const {job,child,dir}=entry
    const item=entry.known.get(key(message))
    if(!item||entry.confirming||!visible(dir)||job.status==='stopping')return cancel(entry)
    entry.confirming=true
    job.status='waiting'
    update(entry)
    let accepted=false
    try{accepted=await confirmStep({...ref(item),name:item.name,assistant:job.name})}
    catch{}finally{entry.confirming=false}
    if(!accepted||!visible(dir)||!running(job)||job.status==='stopping')return cancel(entry)
    if(child.stdin.writable)child.stdin.write('{"accepted":true}\n')
  }
  function execute(dir,item,step,known,inputs){
    const startedAt=Date.now()
    const job={...ref(item),name:item.name,step:{...ref(step),name:step.name},status:'starting',
      startedAt,updatedAt:startedAt,events:[]}
    const payload=JSON.stringify({action:'run',...ref(item),inputs,resident:ref(step),interactive:true,confirmed:true})
    if(Buffer.byteLength(payload)>8*1024*1024)throw Error('启动参数超过 8 MiB，请缩小输入。')
    const child=launch(dir)
    const {promise:done,resolve}=Promise.withResolvers()
    const entry={dir,job,child,known,done,resolve}
    jobs.set(key(item),entry)
    for(const [id,record] of jobs)if(jobs.size>60&&!running(record.job))jobs.delete(id)
    let success=false,transportError=false
    child.stdin.on('error',()=>{})
    child.once('error',()=>{transportError=true})
    child.once('close',code=>{
      if(transportError)return finish(entry,'failed','LOCAL_ENGINE')
      if(job.status==='stopping'||entry.error==='USER_CANCELLED')return finish(entry,'stopped')
      if(success&&code===0)return finish(entry,'completed')
      finish(entry,'failed',entry.error||'EXECUTION_ERROR')
    })
    const lines=createInterface({input:child.stdout})
    lines.on('error',()=>{transportError=true;cancel(entry)})
    lines.on('line',line=>{
      if(!running(job))return
      try{
        const msg=JSON.parse(line)
        if(typeof msg.ok==='boolean'){
          success=msg.ok
          if(!success)entry.error??=safeCode(String(msg.error).split(/[^A-Z0-9_]/)[0])
          if(child.stdin.writable)child.stdin.end()
        }else if(msg.event==='confirm')void confirm(entry,msg)
        else if(msg.event==='progress')progress(entry,msg.data)
        else throw Error('invalid event')
      }catch{transportError=true;cancel(entry)}
    })
    update(entry,{status:'starting',name:item.name})
    child.stdin.write(payload+'\n')
    return structuredClone(job)
  }
  async function start(dir,request,read,authorize){
    if(!visible(dir)||closing)throw Error('请重新登录后启动。')
    const {uuid,version,inputs,step}=request
    if(!uuid||!version||!step?.uuid||!step.version||!inputs||typeof inputs!=='object'||Array.isArray(inputs))
      throw Error('请指定已保存的助手版本、监听步骤和输入参数。')
    if(starting.has(uuid)||active().some(entry=>entry.job.uuid===uuid))
      throw Error('此助手已有版本正在运行或启动，请先停止。')
    if(active().length+starting.size>=5)throw Error('最多同时运行 5 个长期助手，请先停止一个。')
    const generation=epoch
    const valid=()=>generation===epoch&&visible(dir)&&!closing
    starting.add(uuid)
    try{
      const rows=await read({action:'list'})
      const item=rows.find(r=>r.uuid===uuid&&r.version===version&&r.kind==='assistant'&&allowed(r))
      if(!item)throw Error('仅可启动本机已保存且可用的助手。')
      const {items}=await read({action:'inspect',uuid,version})
      const known=new Map(items.map(r=>[key(r),r]))
      const selected=known.get(key(step))
      if(selected?.kind!=='step'||selected.uuid!==step.uuid||selected.version!==step.version)
        throw Error('请从该助手引用的步骤中选择监听步骤。')
      const local=new Set(rows.filter(allowed).map(key))
      if(items.some(r=>!local.has(key(r))))throw Error('长期运行只支持全部依赖均在本机创建的助手。')
      if(items.some(r=>r.capabilities?.some(c=>['desktop_control','clipboard'].includes(c))))
        throw Error('长期运行不支持桌面控制或剪贴板，请改用普通运行。')
      if(!valid())throw Error('登录状态已变化，未启动助手。')
      if(!await confirmStart({name:item.name,version,step:selected,items}))throw Error('已取消启动，未运行助手。')
      if(!valid()||!await authorize()||!valid())throw Error('无法核实当前登录，请重新登录后启动。')
      return execute(dir,item,selected,known,inputs)
    }finally{starting.delete(uuid)}
  }
  return {start,stop,list,attach,detach,shutdown,halt,count:()=>active().length}
}
module.exports={createResidents}
