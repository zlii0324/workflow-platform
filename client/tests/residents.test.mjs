import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {setImmediate as nextTick} from 'node:timers/promises'
import {createResidents,reviewLoops,progressFlags} from '../residents.cjs'

const alice='accounts/site/alice',bob='accounts/site/bob'
const ref=({uuid,version})=>({uuid,version})
const until=()=>Date.now()+60000
const resource=(kind,uuid,name)=>({kind,uuid,hash:'sha-'+uuid,version:'1.0.0',name,status:'ready',origin:'local',capabilities:[]})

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
    if(req.action==='get')return rows.find(r=>r.uuid===req.uuid&&r.version===req.version)
    assert.equal(req.action,'inspect')
    return {items:[rows.find(r=>r.uuid===req.uuid&&r.version===req.version),...items.slice(1)]}
  }
  const start=(overrides={},dir=alice)=>manager.start(dir,{...request,...overrides},read,authorize)
  return {manager,children,publications,reviews,approvals,start,assistant,flow,step,rows,items,request}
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
    resident:request.step,approvedHashes:['sha-bot','sha-flow','sha-listen'],interactive:true,confirmed:true}])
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

test('原会话续期不打断启动授权，恢复时补发在离线期间结束的任务，退出后不再续期',async t=>{
  let now=1000
  t.mock.method(Date,'now',()=>now)
  const gate=Promise.withResolvers()
  const {manager,start,children,publications}=setup({confirmStart:()=>gate.promise})
  await manager.attach(alice,now+10)
  const opening=start()
  await nextTick()
  manager.renew(alice,now+50)
  now+=20
  gate.resolve(true)
  await opening
  assert.equal(manager.list(alice).length,1)
  now+=40
  children[0].close()
  assert.deepEqual(manager.list(alice),[])
  const count=publications.length
  manager.renew(bob,until())
  assert.equal(publications.length,count)
  manager.renew(alice,until())
  assert.equal(publications.length,count+1)
  assert.ok(publications.at(-1)[0].endedAt)
  manager.detach(alice,false)
  manager.renew(alice,until())
  assert.deepEqual(manager.list(alice),[])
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

test('超过 5 个助手仍可启动监听和持续循环，支持单独停止和全部停止',async()=>{
  const gate=Promise.withResolvers()
  const {manager,start,rows,assistant,flow,children,reviews}=setup({confirmStart:()=>gate.promise})
  await manager.attach(alice,until())
  const listeners=Array.from({length:6},(_,i)=>resource('assistant','bot-'+i,'监听助手 '+i))
  rows.push(...listeners)
  const pending=Promise.all(listeners.map(r=>start(ref(r))))
  await nextTick()
  assert.equal(reviews.length,listeners.length)
  assert.equal(children.length,0)
  gate.resolve(true)
  await pending
  assistant.nodes=[{...ref(flow),loop:{count:0,interval_seconds:10}}]
  const loop=await start({loop:true,step:undefined})
  assert.equal(manager.count(),7)
  assert.deepEqual(new Set(manager.list(alice).map(job=>job.uuid)),
    new Set([...listeners,assistant].map(r=>r.uuid)))
  manager.stop(alice,loop)
  const last=children.at(-1)
  assert.deepEqual(last.writes.slice(1),[{control:'cancel'}])
  last.close(null)
  assert.equal(manager.count(),6)
  const pendingStop=manager.halt()
  for(const child of children.slice(0,-1)){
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

test('持续循环根据已保存的流程授权一次，运行参数和步骤限时不被改写',async()=>{
  const {manager,children,start,assistant,flow,request,reviews,approvals,publications}=setup()
  await manager.attach(alice,until())
  assistant.nodes=[{...ref(flow),loop:{count:0,interval_seconds:10}}]
  const job=await start({loop:true,step:undefined,loops:[{name:'private-injected',interval_seconds:0}],
    draft:{},debug:{},approvedHashes:[]})
  const schedule=[{name:flow.name,interval_seconds:10}]
  assert.equal(reviews.length,1)
  assert.deepEqual(reviews[0].loops,schedule)
  assert.deepEqual(job.loops,schedule)
  assert(!job.step)
  const [child]=children
  assert.deepEqual(child.writes,[{action:'run',...ref(request),inputs:request.inputs,loop:true,
    approvedHashes:['sha-bot','sha-flow','sha-listen'],interactive:true,confirmed:true}])
  child.progress('running',{...ref(flow),iteration:1})
  child.progress('running',{...ref(flow),iteration:2})
  const [running]=manager.list(alice)
  assert.equal(running.status,'running')
  assert.equal(running.events[0].iteration,2)
  assert.equal(approvals.length,0)
  assert.doesNotMatch(JSON.stringify(publications),/private-|sha-/)
  manager.stop(alice,job)
  assert.deepEqual(child.writes.at(-1),{control:'cancel'})
  child.close()
  assert.equal(manager.count(),0)
})

test('同一流程在下游复用时按节点区分，保留每轮下游完成和间隔等待，且不转发输入输出',async()=>{
  const {manager,children,start,assistant,flow,step,approvals,publications}=setup()
  await manager.attach(alice,until())
  const poll='private-poll',process='private-process'
  assistant.nodes=[{...ref(flow),id:poll,loop:{count:0,interval_seconds:10}},
    {...ref(flow),id:process,depends_on:[poll]}]
  const job=await start({loop:true,step:undefined})
  const [child]=children
  const values={inputs:'private-in',outputs:'private-out',name:'private-name'}
  for(const iteration of [1,2]){
    const root={...ref(flow),iteration,node_path:[poll],...values}
    const downstream={...root,node_path:[process]}
    const task={iteration,node_path:[process,'private-step'],...values}
    child.progress('running',root)
    assert.equal(manager.list(alice)[0].events[0].downstream,undefined)
    child.progress('success',root)
    child.progress('running',downstream)
    for(let i=0;i<24;i++){
      child.progress('running',task)
      child.progress('step_success',task)
    }
    child.progress('success',downstream)
    child.progress('loop_wait',root)
    child.progress('heartbeat')
    const [current]=manager.list(alice)
    assert.equal(current.status,'running')
    assert.equal(current.events.length,40)
    assert.deepEqual(current.events.slice(0,3).map(e=>[e.name,e.status,e.downstream,e.iteration]),[
      [flow.name,'loop_wait',undefined,iteration],
      [flow.name,'success',true,iteration],
      [step.name,'step_success',true,iteration],
    ])
  }
  const [{events}]=manager.list(alice)
  assert.deepEqual(events.filter(e=>e.status==='loop_wait').map(e=>e.iteration),[2,1])
  assert.deepEqual(events.filter(e=>e.status==='success'&&e.downstream).map(e=>e.iteration),[2,1])
  assert.equal(approvals.length,0)
  assert.doesNotMatch(JSON.stringify(publications),/private-|sha-/)
  manager.stop(alice,job)
  child.close()
})

test('长期任务按组授权，组员和下游按流程实例区分，每轮全组只等待一次',async()=>{
  const {manager,children,start,assistant,flow,items,reviews,publications}=setup()
  await manager.attach(alice,until())
  const check=resource('workflow','check','检查邮件')
  items.push(check)
  const loop={group:'g1',count:0,interval_seconds:10}
  assistant.nodes=[
    {...ref(check),id:'private-a',loop},
    {...ref(flow),id:'private-b',loop,depends_on:['private-a']},
    {...ref(flow),id:'private-c',depends_on:['private-b']}
  ]
  const job=await start({loop:true,step:undefined,group:'private-injected'})
  assert.deepEqual(job.loops,[{group:'g1',name:'循环组 1 · 检查邮件、接收消息',interval_seconds:10}])
  assert.equal(reviews.length,1)
  assert.deepEqual(reviews[0].loops,job.loops)
  const [child]=children
  const event=(resource,...node_path)=>({...ref(resource),iteration:1,node_path,group:'private-injected'})
  child.progress('running',event(check,'private-a'))
  child.progress('step_success',event(items[2],'private-b','private-step'))
  child.progress('success',event(flow,'private-b'))
  child.progress('success',event(flow,'private-c'))
  child.progress('loop_wait',event(flow,'private-b'))
  child.progress('loop_wait',event(check,'private-a'))
  const [{events,status}]=manager.list(alice)
  assert.equal(status,'running')
  assert.deepEqual(events.filter(e=>e.iteration).map(e=>[e.status,e.group,e.downstream]),[
    ['loop_wait','g1',undefined],['success',undefined,true],['success','g1',undefined],
    ['step_success','g1',undefined],['running','g1',undefined]
  ])
  assert.doesNotMatch(JSON.stringify(publications),/private-|sha-/)
  manager.stop(alice,job)
  child.close()
})

test('常驻任务只转发空轮与条件未命中标记，等待后可继续，且不泄露比较值',async()=>{
  const {manager,children,start,assistant,flow,items,publications}=setup()
  await manager.attach(alice,until())
  const poll=resource('workflow','poll','检查邮件')
  items.push(poll)
  assistant.nodes=[
    {...ref(poll),id:'private-check',loop:{count:0,interval_seconds:10}},
    {...ref(flow),id:'private-parse',depends_on:['private-check']}
  ]
  const job=await start({loop:true,step:undefined})
  const [child]=children
  const values={inputs:'private-in',outputs:'private-out',condition:'private-value',name:'private-name'}
  const source={...values,...ref(poll),iteration:1,node_path:['private-check']}
  const target={...values,...ref(flow),iteration:1,node_path:['private-parse']}
  child.progress('running',source)
  child.progress('skipped',{...target,no_output:'private-value',condition_unmet:1})
  child.progress('skipped',{...source,node_path:target.node_path,no_output:true})
  child.progress('skipped',{...target,no_output:true})
  child.progress('loop_wait',{...source,no_output:true})
  child.progress('heartbeat')
  const [waiting]=manager.list(alice)
  assert.equal(waiting.status,'running')
  assert.equal(waiting.events.filter(e=>e.status==='skipped').length,1)
  assert.deepEqual(waiting.events.slice(0,2).map(e=>[e.name,e.status,e.no_output,e.downstream]),[
    [poll.name,'loop_wait',true,undefined],[flow.name,'skipped',true,true]
  ])
  child.progress('running',{...source,iteration:2})
  child.progress('skipped',{...target,iteration:2,condition_unmet:true})
  child.progress('loop_wait',{...source,iteration:2,no_output:'private-value'})
  const [again]=manager.list(alice)
  assert.deepEqual(again.events.slice(0,3).map(e=>[e.status,e.no_output,e.condition_unmet,e.iteration]),[
    ['loop_wait',undefined,undefined,2],['skipped',undefined,true,2],['running',undefined,undefined,2]
  ])
  assert.doesNotMatch(JSON.stringify(publications),/private-|sha-/)
  manager.stop(alice,job)
  child.close()
})

test('本轮结束与无产出可同时标记，等待后仍从循环起点运行，直到手动停止',async()=>{
  const {manager,children,start,assistant,flow,items,publications,reviews}=setup()
  await manager.attach(alice,until())
  const poll=resource('workflow','poll','检查邮件')
  items.push(poll)
  const end_round={op:'eq',path:'/private-field',value:'private-value'}
  assistant.nodes=[
    {...ref(poll),id:'private-check',loop:{count:0,interval_seconds:10},end_round},
    {...ref(flow),id:'private-parse',depends_on:['private-check']}
  ]
  const job=await start({loop:true,step:undefined})
  assert.equal(reviews[0].hasRoundEnd,true)
  assert.equal(reviewLoops(assistant,items,{mode:'from',node:'private-parse'}).hasRoundEnd,false)
  const [child]=children
  for(const iteration of [1,2]){
    const source={...ref(poll),iteration,node_path:['private-check']}
    const target={...ref(flow),iteration,node_path:['private-parse']}
    const flags={round_ended:true,no_output:iteration===2,end_round,outputs:'private-result'}
    child.progress('running',source)
    child.progress('skipped',{...target,round_ended:'private-value'})
    child.progress('skipped',{...target,...flags})
    child.progress('loop_wait',{...source,...flags})
    const [current]=manager.list(alice)
    assert.equal(current.status,'running')
    assert.equal(current.endedAt,undefined)
    assert.deepEqual(current.events.slice(0,3).map(e=>[e.status,e.round_ended,e.no_output,e.iteration]),[
      ['loop_wait',true,iteration===2||undefined,iteration],
      ['skipped',true,iteration===2||undefined,iteration],
      ['running',undefined,undefined,iteration]
    ])
  }
  assert.doesNotMatch(JSON.stringify(publications),/private-|sha-/)
  assert.equal(manager.count(),1)
  manager.stop(alice,job)
  assert.deepEqual(child.writes.at(-1),{control:'cancel'})
  child.close()
  assert.equal(manager.count(),0)
})

test('后台仅允许已配置的流程触发退出，等待并行收尾和根成功回执，不转发条件或输出',async()=>{
  const {manager,children,start,assistant,flow,items,reviews,publications}=setup()
  await manager.attach(alice,until())
  const poll=resource('workflow','poll','轮询')
  items.push(poll)
  const exit_loop={op:'eq',path:'/private-field',value:'private-value'}
  assistant.nodes=[
    {...ref(poll),id:'private-check',loop:{count:0,interval_seconds:10}},
    {...ref(flow),id:'private-parse',depends_on:['private-check'],exit_loop,end_round:{op:'always'}},
    {...ref(flow),id:'private-save',depends_on:['private-parse']}
  ]
  assert.equal(reviewLoops(assistant,items,{mode:'from',node:'private-save'}).hasLoopExit,false)
  assert.equal(reviewLoops(assistant,items,{mode:'from',node:'private-parse'}).hasLoopExit,true)
  const job=await start({loop:true,step:undefined,hasLoopExit:false})
  assert.equal(reviews[0].hasLoopExit,true)
  assert.equal(job.hasLoopExit,true)
  const [child]=children
  const source={...ref(poll),iteration:3,node_path:['private-check']}
  const trigger={...ref(flow),iteration:3,node_path:['private-parse'],loop_exited:true,exit_loop,
    inputs:'private-input',outputs:'private-result',name:'private-name'}
  const target={...trigger,node_path:['private-save']}
  child.progress('running',source)
  for(const forged of [target,{...trigger,...ref(poll)},{...trigger,iteration:0},
    {...trigger,node_path:['private-parse','private-step']},{...trigger,loop_exited:'private-value'}]){
    child.progress('loop_exit',forged)
  }
  child.progress('skipped',target)
  assert.equal(manager.list(alice)[0].events.length,2)
  child.progress('loop_exit',trigger)
  child.progress('heartbeat')
  child.progress('loop_wait',source)
  child.progress('running',source)
  child.progress('skipped',target)
  const [pending]=manager.list(alice)
  assert.equal(pending.status,'exiting')
  assert.equal(pending.endedAt,undefined)
  assert.deepEqual(pending.events.slice(0,3).map(e=>[e.name,e.status,e.loop_exited,e.downstream]),[
    [flow.name,'skipped',true,true],[poll.name,'running',undefined,undefined],[flow.name,'loop_exit',true,true]
  ])
  for(let i=0;i<45;i++)child.progress('skipped',target)
  child.progress('success',{...ref(assistant),node_path:[],loop_exited:true,no_output:true})
  child.message({ok:true,data:{secret:'private-value'}})
  assert.equal(manager.count(),1)
  child.close()
  const [exited]=manager.list(alice)
  assert.equal(exited.status,'completed')
  assert.equal(exited.loop_exited,true)
  assert.equal(exited.events.length,40)
  assert.equal(exited.events.filter(e=>e.status==='loop_exit').length,1)
  assert.equal(exited.events[1].loop_exited,true)
  assert.equal(manager.count(),0)
  assert.doesNotMatch(JSON.stringify(publications),/private-|sha-/)
})

test('持续循环没有触发和根确认不能成功退出，手动停止与并行任务失败优先',async()=>{
  const {manager,children,start,assistant,flow}=setup()
  await manager.attach(alice,until())
  assistant.nodes=[{...ref(flow),id:'check',loop:{count:0,interval_seconds:10},exit_loop:{op:'empty'}}]
  for(const [trigger,root,stop,status] of [
    [false,false,false,'failed'],[false,true,false,'failed'],[true,false,false,'failed'],
    [true,true,true,'stopped'],[true,true,false,'failed']
  ]){
    const job=await start({loop:true,step:undefined})
    const child=children.at(-1)
    if(trigger)child.progress('loop_exit',{...ref(flow),node_path:['check'],iteration:1,loop_exited:true})
    if(root)child.progress('success',{...ref(assistant),node_path:[],loop_exited:true})
    if(stop)manager.stop(alice,job)
    child.message(trigger&&root&&!stop?{ok:false,error:'TIMEOUT'}:{ok:true,data:{}})
    child.close()
    const [result]=manager.list(alice)
    assert.equal(result.status,status)
    assert.equal(result.loop_exited,undefined)
  }
})

test('退出标记只接受布尔真，且仅可用于触发、跳过和根成功事件',()=>{
  const event={loop_exited:true,node_path:['check'],outputs:'private-value'}
  for(const status of ['running','loop_wait','success','failed','heartbeat'])
    assert.deepEqual(progressFlags({...event,status}),{})
  assert.deepEqual(progressFlags({...event,status:'success',node_path:[]}),{loop_exited:true})
  assert.deepEqual(progressFlags({...event,status:'skipped',round_ended:true}),{loop_exited:true})
  assert.deepEqual(progressFlags({...event,status:'loop_exit',loop_exited:'private-value'}),{})
})

test('前台确认合并同组次数和间隔，跳过同组上游和不相关的循环',()=>{
  const {assistant,flow,items}=setup()
  const loop={group:'mail',count:4,interval_seconds:8}
  assistant.nodes=[
    {...ref(flow),id:'a',loop},
    {...ref(flow),id:'b',loop,depends_on:['a']},
    {...ref(flow),id:'c',loop:{count:2,interval_seconds:5}}
  ]
  assert.deepEqual(reviewLoops(assistant,items).loops,[
    {group:'mail',name:'循环组 mail · 接收消息（2 个节点）',count:4,interval_seconds:8},
    {name:'接收消息',count:2,interval_seconds:5}
  ])
  assert.deepEqual(reviewLoops(assistant,items,{mode:'from',node:'b'}).loops,[
    {group:'mail',name:'循环组 mail · 接收消息',count:4,interval_seconds:8}
  ])
  assert.deepEqual(reviewLoops(assistant,items,{mode:'only',node:'a'}).loops,[])
})

test('在授权之前拒绝无效组标识、单成员和次数、间隔不一致的循环组',async()=>{
  const {manager,start,assistant,flow,children,reviews}=setup()
  await manager.attach(alice,until())
  const loop={group:'g1',count:0,interval_seconds:10}
  for(const changes of [null,{group:'1g'},{group:'x'.repeat(33)},{count:2},{interval_seconds:1}]){
    assistant.nodes=[{...ref(flow),id:'a',loop}]
    if(changes)assistant.nodes.push({...ref(flow),id:'b',loop:{...loop,...changes}})
    await assert.rejects(start({loop:true,step:undefined}),/循环组/)
  }
  assert.equal(children.length,0)
  assert.equal(reviews.length,0)
})

test('拒绝未配置、有限次、间隔无效或混用监听步骤的持续循环请求',async()=>{
  const {manager,children,start,assistant,flow,step,reviews}=setup()
  await manager.attach(alice,until())
  const loop={loop:true,step:undefined}
  await assert.rejects(start(loop),/没有持续循环/)
  for(const [count,interval_seconds] of [[3,5],[0,0],[0,86401],[0,1.5]]){
    assistant.nodes=[{...ref(flow),loop:{count,interval_seconds}}]
    await assert.rejects(start(loop))
  }
  assistant.nodes=[{...ref(flow),loop:{count:0,interval_seconds:5}}]
  await assert.rejects(start({loop:true}),/监听步骤/)
  await assert.rejects(start({...loop,loop:'true'}))
  step.origin='imported'
  await assert.rejects(start(loop),/本机创建/)
  step.origin='local'
  step.capabilities=['clipboard']
  await assert.rejects(start(loop),/剪贴板/)
  assert.equal(reviews.length,0)
  assert.equal(children.length,0)
})

test('已保存助手可使用列表隐藏的本机依赖，但拒绝隐藏的导入依赖',async()=>{
  const {manager,rows,flow,step,start,children}=setup()
  await manager.attach(alice,until())
  rows.splice(1,2)
  rows.push({...flow,version:'2.0.0'},{...step,version:'2.0.0'})
  await start()
  children[0].close()
  step.origin='imported'
  await assert.rejects(start(),/本机创建/)
})
