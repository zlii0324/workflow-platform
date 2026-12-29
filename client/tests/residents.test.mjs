import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {setImmediate as nextTick} from 'node:timers/promises'
import {createResidents} from '../residents.cjs'

const alice='accounts/site/alice',bob='accounts/site/bob'
const ref=({uuid,version})=>({uuid,version})
const until=()=>Date.now()+60000
const resource=(kind,uuid,name)=>({kind,uuid,version:'1.0.0',name,status:'ready',origin:'local',capabilities:[]})

function setup({confirmStart=async()=>true,confirmStep=async()=>true,authorize=async()=>true}={}){
  const assistant=resource('assistant','bot','消息助手'),step=resource('step','listen','检查新消息')
  step.origin='generated'
  const flow=resource('workflow','flow','接收消息')
  const items=[assistant,flow,step],rows=[...items]
  const request={...ref(assistant),step:ref(step),inputs:{text:'private-input'}}
  const publications=[],children=[],reviews=[],approvals=[]
  function launch(dir){
    const child=Object.assign(new EventEmitter(),{
      dir,stdin:new PassThrough(),stdout:new PassThrough(),writes:[],
      message(msg){this.stdout.write(JSON.stringify(msg)+'\n')},
      progress(status,extra={}){this.message({event:'progress',data:{status,...ref(step),...extra}})},
      confirm(extra={}){this.message({event:'confirm',...ref(step),...extra})},
      close(code=0){this.stdout.end();this.stdin.end();this.emit('close',code)}
    })
    child.stdin.on('data',b=>child.writes.push(JSON.parse(b.toString('utf8'))))
    children.push(child)
    return child
  }
  const manager=createResidents({
    launch,
    confirmStart:details=>{reviews.push(details);return confirmStart(details)},
    confirmStep:details=>{approvals.push(details);return confirmStep(details)},
    publish:jobs=>publications.push(jobs)
  })
  const read=async req=>{
    if(req.action==='list')return rows
    assert.equal(req.action,'inspect')
    return {items:[rows.find(r=>r.uuid===req.uuid&&r.version===req.version),...items.slice(1)]}
  }
  const start=(overrides={},dir=alice)=>manager.start(dir,{...request,...overrides},read,authorize)
  return {manager,children,publications,reviews,approvals,start,assistant,flow,step,rows,request}
}

test('启动确认和停止清理期间禁止同一助手重复启动，结束后允许重新启动',async()=>{
  const gate=Promise.withResolvers()
  const {manager,children,start,request,reviews}=setup({confirmStart:()=>gate.promise})
  await manager.attach(alice,until())
  const opening=start({debug:{paused:true},draft:{},remote:{},confirmed:false})
  await nextTick()
  assert.equal(reviews.length,1)
  assert.equal(children.length,0)
  await assert.rejects(start(),/正在运行或启动/)
  await assert.rejects(start({version:'2.0.0'}),/正在运行或启动/)
  gate.resolve(true)
  const job=await opening
  const [child]=children
  assert.equal(manager.count(),1)
  assert.equal(child.dir,alice)
  assert.deepEqual(child.writes,[{action:'run',...ref(request),inputs:request.inputs,
    resident:request.step,interactive:true,confirmed:true}])
  assert.equal(manager.stop(alice,job).status,'stopping')
  manager.stop(alice,job)
  assert.deepEqual(child.writes.slice(1),[{control:'cancel'}])
  assert.ok(child.stdin.writableEnded)
  await assert.rejects(start(),/正在运行或启动/)
  child.close(null)
  assert.equal(manager.list(alice)[0].status,'stopped')
  assert.equal(manager.count(),0)
  await start()
  assert.equal(children.length,2)
  children[1].close()
})

test('取消未决步骤后，迟来的确认不能恢复运行或写入关闭的管道',async()=>{
  const gate=Promise.withResolvers()
  const {manager,start,children,step,assistant,approvals}=setup({confirmStep:()=>gate.promise})
  await manager.attach(alice,until())
  const job=await start()
  const [child]=children
  child.confirm({name:'private-forged-name',inputs:'private-confirm'})
  assert.equal(manager.list(alice)[0].status,'waiting')
  assert.deepEqual(approvals,[{...ref(step),name:step.name,assistant:assistant.name}])
  manager.stop(alice,job)
  gate.resolve(true)
  await nextTick()
  child.progress('heartbeat')
  assert.equal(manager.list(alice)[0].status,'stopping')
  assert.deepEqual(child.writes.slice(1),[{control:'cancel'}])
  child.close()
  assert.equal(manager.list(alice)[0].status,'stopped')
})

test('仅记录可信名称和有限状态，心跳不积累，正常结束需最终回执和进程退出',async()=>{
  const {manager,start,children,step,publications}=setup()
  await manager.attach(alice,until())
  const snapshot=await start()
  snapshot.name='private-write'
  const [child]=children
  child.confirm()
  await nextTick()
  assert.deepEqual(child.writes[1],{accepted:true})
  const privateData={inputs:'private-in',outputs:'private-out',name:'private-name',
    error_code:'private-error',api_key:'private-key',node_path:['private-node']}
  child.progress('running',{...privateData,uuid:'unknown'})
  for(let i=0;i<44;i++)child.progress('running',privateData)
  const [before]=manager.list(alice)
  assert.equal(before.events.length,40)
  assert.equal(before.events[0].name,step.name)
  before.events[0].name='private-write'
  child.progress('heartbeat',privateData)
  assert.equal(manager.list(alice)[0].events[0].status,'running')
  child.message({ok:true,data:{secret:'private-result'}})
  assert.ok(child.stdin.writableEnded)
  assert.equal(manager.count(),1)
  child.close()
  assert.equal(manager.list(alice)[0].status,'completed')
  assert.doesNotMatch(JSON.stringify([publications,manager.list(alice)]),/private-/)
})

test('会话到期隐藏本机任务，同一账号可重新接管，跨账号切换等待旧进程退出',async()=>{
  const {manager,start,children,publications}=setup()
  await manager.attach(alice,until())
  const job=await start()
  const [child]=children
  child.progress('running')
  manager.detach(alice,true)
  const count=publications.length
  child.progress('heartbeat')
  assert.equal(publications.length,count)
  assert.equal(manager.count(),1)
  assert.deepEqual(manager.list(alice),[])
  assert.throws(()=>manager.stop(alice,job))
  await assert.rejects(start(),/重新登录/)
  await manager.attach(alice,until())
  assert.equal(manager.list(alice)[0].startedAt,job.startedAt)
  assert.equal(children.length,1)
  assert.deepEqual(manager.list(bob),[])
  assert.throws(()=>manager.stop(bob,job))
  manager.detach(alice,true)
  const switching=manager.attach(bob,until())
  assert.deepEqual(child.writes.at(-1),{control:'cancel'})
  await assert.rejects(start({},bob),/重新登录/)
  child.close()
  await switching
  assert.deepEqual(manager.list(bob),[])
  assert.deepEqual(manager.list(alice),[])
  await start({},bob)
  assert.equal(children[1].dir,bob)
  assert.deepEqual(manager.list(alice),[])
  children[1].close()
})

test('失效会话不能授权未决启动或新步骤，显式退出终止已启动任务',async()=>{
  const gate=Promise.withResolvers()
  const {manager,start,children,approvals}=setup({confirmStart:()=>gate.promise})
  await manager.attach(alice,until())
  const opening=start()
  await nextTick()
  manager.detach(alice,true)
  await manager.attach(alice,until())
  gate.resolve(true)
  await assert.rejects(opening,/登录/)
  assert.equal(children.length,0)
  await start()
  manager.detach(alice,true)
  children[0].confirm()
  assert.deepEqual(children[0].writes.slice(1),[{control:'cancel'}])
  assert.equal(approvals.length,0)
  children[0].close()
  await manager.attach(alice,until())
  await start()
  manager.detach(alice,false)
  assert.deepEqual(children[1].writes.slice(1),[{control:'cancel'}])
  children[1].close()
})

test('拒绝导入、停用、非引用步骤、桌面与剪贴板权限、未获授权的启动',async()=>{
  const {manager,start,children,assistant,flow,step,reviews}=setup({authorize:async()=>false})
  await manager.attach(alice,until())
  for(const [item,key,value] of [
    [assistant,'origin','imported'],[assistant,'status','archived'],[flow,'origin','imported'],
    [step,'origin','unknown'],[step,'status','blocked'],[flow,'capabilities',['clipboard']],
    [step,'capabilities',['desktop_control']]
  ]){
    const previous=item[key]
    item[key]=value
    await assert.rejects(start())
    item[key]=previous
  }
  for(const overrides of [{inputs:[]},{step:ref(flow)},{step:{...ref(step),version:'2.0.0'}}])
    await assert.rejects(start(overrides))
  assert.equal(reviews.length,0)
  await assert.rejects(start(),/核实/)
  assert.equal(children.length,0)
})

test('正常返回、异常 EOF、失败、畸形消息和拒绝确认分别结束，关闭时等待工作进程清理',async()=>{
  const {manager,start,children,publications}=setup({confirmStep:async()=>false})
  await manager.attach(alice,until())
  for(const [reply,status,error] of [
    [null,'failed','EXECUTION_ERROR'],
    [{ok:false,error:'USER_CANCELLED'},'stopped',undefined],
    [{ok:false,error:'TIMEOUT: private-file'},'failed','TIMEOUT'],
    [{ok:true,data:{text:'private-text'}},'completed',undefined]
  ]){
    await start()
    const child=children.at(-1)
    if(reply)child.message(reply)
    child.close()
    const [job]=manager.list(alice)
    assert.equal(job.status,status)
    assert.equal(job.error,error)
  }
  await start()
  const bad=children.at(-1)
  bad.stdout.write('not-json-private-content\n')
  assert.deepEqual(bad.writes.at(-1),{control:'cancel'})
  bad.close()
  assert.equal(manager.list(alice)[0].error,'LOCAL_ENGINE')
  await start()
  const last=children.at(-1)
  last.confirm()
  await nextTick()
  assert.deepEqual(last.writes.slice(1),[{control:'cancel'}])
  let done=false
  const shutdown=manager.shutdown().then(()=>{done=true})
  await nextTick()
  assert.equal(done,false)
  last.close()
  await shutdown
  assert.equal(manager.count(),0)
  await assert.rejects(start())
  assert.doesNotMatch(JSON.stringify(publications),/private-/)
})

test('未决确认计入并发限制，超过上限不会弹窗或创建子进程',async()=>{
  const gate=Promise.withResolvers()
  const {manager,start,rows,assistant,children,reviews}=setup({confirmStart:()=>gate.promise})
  await manager.attach(alice,until())
  const extras=Array.from({length:5},(_,i)=>({...assistant,uuid:'bot-'+i}))
  rows.push(...extras)
  const pending=[assistant,...extras.slice(0,4)].map(r=>start(ref(r)))
  await nextTick()
  assert.equal(reviews.length,5)
  await assert.rejects(start(ref(extras[4])),/最多/)
  assert.equal(children.length,0)
  gate.resolve(true)
  await Promise.all(pending)
  assert.equal(manager.count(),5)
  const pendingStop=manager.halt()
  for(const child of children){
    assert.deepEqual(child.writes.slice(1),[{control:'cancel'}])
    child.close(null)
  }
  await pendingStop
  assert.equal(manager.count(),0)
})

test('即使尚未收到显式登出通知，时钟过期也无法确认步骤或查看任务',async t=>{
  let now=1000
  t.mock.method(Date,'now',()=>now)
  const gate=Promise.withResolvers()
  const {manager,start,children}=setup({confirmStep:()=>gate.promise})
  await manager.attach(alice,now+100)
  await start()
  const [child]=children
  child.confirm()
  now+=101
  assert.deepEqual(manager.list(alice),[])
  gate.resolve(true)
  await nextTick()
  assert.deepEqual(child.writes.slice(1),[{control:'cancel'}])
  child.close()
  await manager.attach(alice,now+100)
  assert.equal(manager.list(alice)[0].status,'stopped')
})
