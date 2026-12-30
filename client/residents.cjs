// One stream per assistant. Background tasks never occupy the foreground run
// pipe. Store only bounded metadata, never parameters, output or provider keys.
const {createInterface}=require('node:readline')
const {debugScope,loopGroupError,loopSchedules,loopScheduleName}=require(
  process.versions.electron?'./dist/graph.cjs':'./src/graph.ts')
const key=r=>r.uuid+'@'+r.version
const ref=({uuid,version})=>({uuid,version})
const running=job=>!job.endedAt
const codes=new Set(['CONNECTION_REFUSED','DEPENDENCY_MISSING','EXECUTION_ERROR','FILE_ALREADY_EXISTS',
  'FILE_NOT_FOUND','INPUT_VALIDATION_ERROR','INTEGRITY_ERROR','INVALID_ARGUMENT','OUTPUT_VALIDATION_ERROR',
  'PERMISSION_DENIED','PLATFORM_UNSUPPORTED','RESULT_TOO_LARGE','RUNNER_BUSY','SERIALIZATION_ERROR',
  'STEP_FORMAT_ERROR','TIMEOUT','USER_CANCELLED'])
const safeCode=value=>codes.has(value)?value:undefined
const phases=new Set(['preparing','running','waiting','loop_wait','loop_exit','skipped','step_success','step_failed','success','failed','timeout','cancelled','heartbeat'])
const allowed=r=>r.status==='ready'&&['local','generated'].includes(r.origin)

// A round may finish early with no output. Keep both flags without passing
// condition values or any other payload supplied alongside them.
function progressFlags(event){
  const flags={}
  if(event.loop_exited===true&&(event.status==='loop_exit'||event.status==='skipped'||
      (event.status==='success'&&Array.isArray(event.node_path)&&event.node_path.length===0))){
    flags.loop_exited=true
  }else if(event.status==='skipped'||event.status==='loop_wait'){
    if(event.round_ended===true)flags.round_ended=true
    else if(event.status==='skipped'&&event.condition_unmet===true)flags.condition_unmet=true
  }
  if(!flags.condition_unmet&&event.no_output===true&&['loop_wait','skipped','success'].includes(event.status))
    flags.no_output=true
  return flags
}

// Use the same grouping and reachability rules for consent and the run dialog.
// Only the display schedule leaves the main process. Paths and bindings stay local.
function reviewLoops(spec,items,debug){
  const loops=[],loopNodes=new Map()
  if(spec.kind!=='assistant'||debug?.mode==='only')return {loops,loopNodes}
  const nodes=spec.nodes??[]
  const error=loopGroupError(nodes.map(node=>({...node,depends_on:node.depends_on??[]})))
  if(error)throw Error(error)
  const active=debug?.mode==='from'?debugScope(spec,debug.node).active:undefined
  const names=Object.fromEntries(items.filter(item=>item.kind==='workflow').map(item=>[key(item),item.name]))
  for(const node of nodes)loopNodes.set(node.id,{repeated:false,workflow:key(node),exit:!!node.exit_loop})
  for(const schedule of loopSchedules(spec,active)){
    const {count,interval_seconds,group,nodes:members}=schedule
    if(!Number.isInteger(count)||count<0||count>10000||!Number.isInteger(interval_seconds)||interval_seconds<1||interval_seconds>86400)
      throw Error('请检查助手的循环次数与间隔。')
    const row={name:loopScheduleName(schedule,names),interval_seconds}
    if(group)row.group=group
    if(count)row.count=count
    loops.push(row)
    for(const node of members)Object.assign(loopNodes.get(node.id),{
      repeated:count!==1,group,leader:node===members[0]
    })
  }
  const hasRoundEnd=nodes.some(n=>n.end_round&&(!active||active.has(n.id)))
  const hasLoopExit=nodes.some(n=>n.exit_loop&&(!active||active.has(n.id)))
  return {loops,loopNodes,hasRoundEnd,hasLoopExit}
}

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
      if(job.events.length>40){
        // Keep recent activity, then favour round boundaries and grouped or downstream
        // workflow completions over individual step updates on large graphs.
        const discard=job.loops?job.events.findLastIndex((e,i)=>
          i>=8&&e.status!=='loop_wait'&&e.status!=='loop_exit'&&e.status!=='skipped'&&!((e.group||e.downstream)&&e.status==='success')):-1
        job.events.splice(discard<0?job.events.findLastIndex(e=>e.status!=='loop_exit'):discard,1)
      }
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
  function renew(dir,until){
    if(owner!==dir||!expires||closing)return
    // Preserve pending starts and approvals. If we missed events during an
    // outage, send a fresh snapshot even when all tasks have finished.
    const missed=!visible(dir)
    expires=until
    if(missed)publish(list(dir))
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
    const iteration=Number.isSafeInteger(event.iteration)&&event.iteration>0?event.iteration:undefined
    const loopNode=Array.isArray(event.node_path)&&event.node_path.length?entry.loopNodes?.get(event.node_path[0]):undefined
    const flags=progressFlags(event)
    if(status==='loop_wait'||status==='loop_exit'||status==='skipped'){
      if(!Array.isArray(event.node_path)||event.node_path.length!==1||item.kind!=='workflow')return
      if(entry.loopNodes&&loopNode?.workflow!==key(item))return
      if(status==='loop_wait'&&(job.status==='exiting'||!iteration||!loopNode?.repeated||!loopNode.leader))return
      if(status==='loop_exit'){
        if(!iteration||!loopNode?.exit||!flags.loop_exited||!job.loops||job.status==='exiting')return
        job.status='exiting'
      }
      if(status==='skipped'&&!flags.no_output&&!flags.condition_unmet&&!flags.round_ended&&!flags.loop_exited)return
    }
    if(flags.loop_exited){
      if(job.status!=='exiting')return
      if(status==='success'){
        if(key(item)!==key(job))return
        entry.exited=true
      }
    }
    if(!entry.confirming&&job.status!=='exiting'&&['running','waiting','loop_wait','heartbeat'].includes(status))
      job.status=status==='waiting'?'waiting':'running'
    const error=safeCode(event.error_code)
    if(error&&event.node_path?.length===0)entry.error=error
    const group=loopNode?.group
    const downstream=iteration&&loopNode&&!group&&!loopNode.repeated?true:undefined
    update(entry,heartbeat?null:{status,name:item.name,error,iteration,group,downstream,...flags})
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
  function execute(dir,item,mode,known,inputs,loopNodes){
    const startedAt=Date.now()
    const job={...ref(item),name:item.name,...mode,status:'starting',startedAt,updatedAt:startedAt,events:[]}
    const execution=mode.step?{resident:ref(mode.step)}:{loop:true}
    const approvedHashes=[...known.values()].map(i=>i.hash)
    const payload=JSON.stringify({action:'run',...ref(item),inputs,...execution,approvedHashes,interactive:true,confirmed:true})
    if(Buffer.byteLength(payload)>8*1024*1024)throw Error('启动参数超过 8 MiB，请缩小输入。')
    const child=launch(dir)
    const {promise:done,resolve}=Promise.withResolvers()
    const entry={dir,job,child,known,done,resolve,loopNodes}
    jobs.set(key(item),entry)
    for(const [id,record] of jobs)if(jobs.size>60&&!running(record.job))jobs.delete(id)
    let success=false,transportError=false
    child.stdin.on('error',()=>{})
    child.once('error',()=>{transportError=true})
    child.once('close',code=>{
      if(transportError)return finish(entry,'failed','LOCAL_ENGINE')
      if(job.status==='stopping'||entry.error==='USER_CANCELLED')return finish(entry,'stopped')
      if(success&&code===0){
        // A continuous run cannot finish just because a round ended.
        if(job.loops&&!entry.exited)return finish(entry,'failed','EXECUTION_ERROR')
        if(entry.exited)job.loop_exited=true
        return finish(entry,'completed')
      }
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
    const {uuid,version,inputs,step,loop}=request
    if(!uuid||!version||!inputs||typeof inputs!=='object'||Array.isArray(inputs))
      throw Error('请指定已保存的助手和输入参数。')
    if(loop===true?step!==undefined:loop!==undefined||!step?.uuid||!step.version)
      throw Error('请选择流程循环或一个监听步骤。')
    if(starting.has(uuid)||active().some(entry=>entry.job.uuid===uuid))
      throw Error('此助手正在运行或启动，请先停止。')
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
      let mode,loopNodes,loops=[],hasRoundEnd=false,hasLoopExit=false
      if(loop||items.some(r=>r.loops?.length)){
        // Never trust renderer-supplied schedules or names for launch consent.
        const spec=await read({action:'get',uuid,version})
        if(spec?.kind!=='assistant'||key(spec)!==key(item))throw Error('助手已变化，请刷新重试。')
        if(spec.nodes?.some(node=>node.loop&&known.get(key(node))?.kind!=='workflow'))
          throw Error('请检查助手的循环流程。')
        const review=reviewLoops(spec,items)
        loops=review.loops
        loopNodes=review.loopNodes
        hasRoundEnd=review.hasRoundEnd
        hasLoopExit=review.hasLoopExit
      }
      const continuous=loops.some(row=>!row.count)
      if(loop){
        if(!continuous)throw Error('该助手没有持续循环的流程，请使用普通运行。')
        mode={loops,hasLoopExit}
      }else{
        if(continuous)throw Error('已设置持续循环，请使用启动循环。')
        const selected=known.get(key(step))
        if(selected?.kind!=='step'||selected.uuid!==step.uuid||selected.version!==step.version)
          throw Error('请从该助手引用的步骤中选择监听步骤。')
        mode={step:{...ref(selected),name:selected.name}}
      }
      // A pinned dependency can be absent from the latest-only catalog. Inspect
      // provides its provenance, and the engine checks status at execution.
      const catalog=new Map(rows.map(row=>[key(row),row]))
      if(items.some(r=>!['local','generated'].includes(r.origin)||
          (catalog.has(key(r))&&!allowed(catalog.get(key(r))))))
        throw Error('长期运行只支持全部依赖均在本机创建的助手。')
      if(items.some(r=>r.capabilities?.some(c=>['desktop_control','clipboard'].includes(c))))
        throw Error('长期运行不支持桌面控制或剪贴板，请改用普通运行。')
      if(!valid())throw Error('登录状态已变化，未启动助手。')
      if(!await confirmStart({name:item.name,loops,hasRoundEnd,...mode,items}))throw Error('已取消启动，未运行助手。')
      if(!valid()||!await authorize()||!valid())throw Error('无法核实当前登录，请重新登录后启动。')
      return execute(dir,item,mode,known,inputs,loopNodes)
    }finally{starting.delete(uuid)}
  }
  return {start,stop,list,attach,renew,detach,shutdown,halt,count:()=>active().length}
}
module.exports={createResidents,reviewLoops,progressFlags}
