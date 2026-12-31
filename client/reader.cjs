// One account and one ordered response stream per process. Database reads use
// fresh transactions. There is no cache of permissions or resource contents.
const {createInterface}=require('node:readline')
const readActions=new Set(['list','get','history','inspect','draftGet','llmCandidates','llmContracts','validate','validateRegex'])
function createReader(launch){
  let active
  function close(worker=active){
    if(!worker||worker.closed)return
    if(worker===active)active=null
    worker.closed=true
    clearTimeout(worker.timer)
    worker.child.kill()
    for(const resolve of worker.queue.splice(0))resolve({ok:false,error:'本地读取中断或超时（LOCAL_READ），请重试。'})
  }
  function open(dir){
    close()
    const child=launch(dir)
    const worker=active={child,dir,queue:[],closed:false}
    const stop=()=>close(worker)
    child.once('error',stop)
    child.once('close',stop)
    child.stdin.on('error',stop)
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
    lines.on('line',line=>{
      if(worker.closed)return
      try{
        const result=JSON.parse(line)
        if(typeof result?.ok!=='boolean'||!worker.queue.length)return stop()
        worker.queue.shift()(result)
        arm(worker)
      }catch{stop()}
    })
    return worker
  }
  function arm(worker){
    clearTimeout(worker.timer)
    worker.timer=setTimeout(()=>close(worker),worker.queue.length?60000:180000)
    worker.timer.unref()
  }
  function read(req,dir){
    if(!readActions.has(req.action))throw Error('只读引擎拒绝此操作。')
    const body=JSON.stringify(req)+'\n'
    const worker=active?.dir===dir?active:open(dir)
    return new Promise(resolve=>{
      worker.queue.push(resolve)
      if(worker.queue.length===1)arm(worker)
      worker.child.stdin.write(body)
    })
  }
  return {read,close}
}
module.exports={createReader,readActions}
