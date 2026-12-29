import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {createWorkspace} from '../workspace.cjs'
import llm from '../llm.cjs'

const alice = {uuid:'08e82bec-6167-4c85-9e4a-308ae30d0738',login:'alice',is_active:true}
const bob = {...alice,uuid:'f800546d-aa2b-46b2-8fb6-65342d90c560',login:'bob'}
const login = {action:'login',login:'alice',password:' test pwd '}
function setup(options={}) {
  const sent = [], http = []
  const state = {user:alice,status:200}
  const workspace = createWorkspace({
    url:'http://127.0.0.1:8012/',home:'local',
    async fetchImpl(url,req) {
      http.push({url,...req})
      if (state.offline) throw Error('offline')
      if (url.endsWith('/prompts')) return Response.json({items:[]})
      return Response.json({user:state.user,token:'private'},{status:state.status})
    },
    async send(req,dir) { sent.push({req,dir}); return {ok:true,data:[]} },
    confirmRun:async()=>true,
    ...options
  })
  return {...workspace,http,sent,state}
}

test('未登录和凭据错误均不能访问工作区',async()=>{
  const {request,sent,http,state}=setup()
  assert.deepEqual(await request({action:'session'}),{ok:true,data:null})
  for (const action of ['list','save','seed','get','run']) {
    assert.equal((await request({action,token:'fake',uuid:alice.uuid})).code,'AUTH_REQUIRED')
  }
  assert.equal(http.length,0)
  state.status=403
  assert.equal((await request(login)).ok,false)
  assert.equal((await request({action:'list'})).code,'AUTH_REQUIRED')
  assert.equal(sent.length,0)
})

test('会话只在主进程使用，登录、读取和注销遵守接口约定',async()=>{
  const {request,sent,http}=setup()
  assert.deepEqual(await request(login),{ok:true,data:alice})
  assert.equal(http[0].redirect,'error')
  assert.deepEqual(JSON.parse(http[0].body),{login:login.login,password:login.password})
  await request({action:'list',remote:'forged',dir:'other',confirmed:true})
  assert.deepEqual(sent[0].req,{action:'list'})
  assert.equal(path.basename(sent[0].dir),alice.uuid)
  assert.deepEqual(await request({action:'logout'}),{ok:true,data:null})
  assert.deepEqual(http.map(x=>x.url.split('/').pop()),['login','me','logout'])
  assert.equal(http[1].headers.Authorization,'Bearer private')
  assert.equal(http[2].headers.Authorization,'Bearer private')
  assert.equal((await request({action:'list'})).code,'AUTH_REQUIRED')
})

test('切换账号或同名重建后隔离数据，改登录名保留原工作区',async()=>{
  const {request,sent,state}=setup()
  for (const user of [alice,bob,{...alice,login:'new'},{...bob,login:'alice'}]) {
    state.user=user
    await request({...login,login:user.login})
    await request({action:'list'})
    await request({action:'logout'})
  }
  assert.notEqual(sent[0].dir,sent[1].dir)
  assert.equal(sent[0].dir,sent[2].dir)
  assert.notEqual(sent[0].dir,sent[3].dir)
})

test('失效会话和错误身份阻止本地操作',async()=>{
  for(const change of [{status:401},{status:403},{user:bob}]) {
    const {request,sent,state}=setup()
    await request(login)
    Object.assign(state,change)
    assert.equal((await request({action:'seed'})).code,'AUTH_REQUIRED')
    assert.equal((await request({action:'session'})).data,null)
    assert.equal(sent.length,0)
  }
})

test('拒绝非本机明文服务与非法目录标识',async()=>{
  const unsafe=setup({url:'http://example.com'})
  assert.equal((await unsafe.request(login)).ok,false)
  assert.equal(unsafe.http.length,0)
  const {state,request}=setup()
  state.user={...alice,uuid:'../bob'}
  assert.equal((await request(login)).ok,false)
})

test('运行确认期间禁止切换账号，确认后再次验证账号状态',async()=>{
  const {request,state,sent}=setup({confirmRun:async()=>{
    assert.equal((await request({action:'logout'})).code,'BUSY')
    state.status=403
    return true
  }})
  await request(login)
  assert.equal((await request({action:'run'})).code,'AUTH_REQUIRED')
  assert.equal(sent.length,0)
})

test('退出后丢弃上一账号未完成的本地读取结果',async()=>{
  const started=Promise.withResolvers(), reply=Promise.withResolvers()
  const {request,state}=setup({send:()=>{started.resolve();return reply.promise}})
  await request(login)
  const pending=request({action:'list'})
  await started.promise
  await request({action:'logout'})
  state.user=bob
  await request({...login,login:'bob'})
  reply.resolve({ok:true,data:['alice private']})
  assert.equal((await pending).code,'AUTH_REQUIRED')
  assert.deepEqual((await request({action:'session'})).data,bob)
})

test('登录后临时断网可用本地库，远端操作被拒绝，注销清除离线访问', async()=>{
  const {state,request,sent}=setup()
  await request(login)
  state.offline=true
  assert.equal((await request({action:'session'})).data.offline,true)
  assert.equal((await request({action:'list'})).ok,true)
  assert.equal((await request({action:'upload'})).ok,false)
  await request({action:'run',uuid:'item',version:'1.0.0'})
  assert.equal(sent[1].req.connection.offline,true)
  await request({action:'logout'})
  assert.equal((await request({action:'list'})).code,'AUTH_REQUIRED')
})

test('远端操作只使用主进程提供的身份与地址，不能附带任意脚本或本机路径',async()=>{
  const {request,sent}=setup()
  await request(login)
  const selected=[{uuid:'item',version:'1.0.0',hash:'sha'}]
  await request({action:'upload',uuid:'item',version:'1.0.0',selected,
    connection:{url:'https://other',token:'fake'},spec:{code:'anything'},dir:'other'})
  const payload=sent[0].req
  assert.equal(payload.connection.url,'http://127.0.0.1:8012')
  assert.equal(payload.connection.token,'private')
  assert.equal(payload.connection.account,alice.uuid)
  assert.deepEqual(payload.selected,selected)
  assert.equal(payload.spec,undefined)
  assert.equal(payload.dir,undefined)
  await request({action:'draftPut',kind:'step',document:{name:'abc'}})
  assert.equal(sent[1].req.connection,undefined)
})

test('调试只允许控制当前会话中已启动的脚本，不能伪造步骤确认',async()=>{
  const active=Promise.withResolvers(), done=Promise.withResolvers(), commands=[]
  const {request}=setup({control:name=>{commands.push(name);return true},
    send:async req=>{active.resolve(req);return done.promise}})
  await request(login)
  assert.equal((await request({action:'control',command:'step'})).ok,false)
  const pending=request({action:'run',uuid:'test',version:'1.0.0',debug:{paused:true}})
  assert.deepEqual((await active.promise).debug,{paused:true})
  assert.equal((await request({action:'control',command:'accepted'})).ok,false)
  for(const command of ['step','resume','pause','cancel']){
    assert.equal((await request({action:'control',command,accepted:true})).ok,true)
  }
  assert.deepEqual(commands,['step','resume','pause','cancel'])
  done.resolve({ok:false,error:'USER_CANCELLED'})
  await pending
  assert.equal((await request({action:'control',command:'resume'})).ok,false)
})

test('选择文件需要登录，只传扩展名和模式给系统对话框，路径不经服务器',async()=>{
  const calls=[]
  const {request,http,sent}=setup({chooseFile:async options=>{
    calls.push(options)
    return options.save?null:'/private/报表.xlsx'
  }})
  const pick={action:'chooseFile',save:false,accept:['.xlsx','.CSV','.csv'],defaultPath:'/private/ignored'}
  assert.equal((await request(pick)).code,'AUTH_REQUIRED')
  await request(login)
  for(const accept of [['/path'],['.xlsx;*.txt'],[null],['*'],'.xls'])
    assert.equal((await request({...pick,accept})).ok,false)
  assert.deepEqual(await request(pick),{ok:true,data:'/private/报表.xlsx'})
  assert.deepEqual(await request({...pick,save:true,accept:[]}),{ok:true,data:null})
  assert.deepEqual(calls,[{save:false,extensions:['xlsx','csv']},{save:true,extensions:[]}])
  assert.equal(sent.length,0)
  assert.ok(!JSON.stringify(http).includes('/private'))
})

test('载入示例仅转发允许的示例名，保留原默认接口，不能指定脚本或触发上传执行',async()=>{
  const {request,sent,http}=setup()
  await request(login)
  for(const demo of [undefined,'title','quality','excel']){
    const reply=await request({action:'seed',demo,confirmed:true,spec:{code:'not allowed'},connection:{token:'forged'}})
    assert.equal(reply.ok,true)
    assert.deepEqual(sent.at(-1).req,demo===undefined?{action:'seed'}:{action:'seed',demo})
  }
  for(const demo of ['all',null,{},['title']])assert.equal((await request({action:'seed',demo})).ok,false)
  assert.equal(sent.length,4)
  assert.ok(http.every(entry=>entry.url.endsWith('/login')||entry.url.endsWith('/me')))
})

test('防连点独立于界面确认，重复操作在发送前被拦截，失败后可以重试',async()=>{
  let calls=0
  const pending=Promise.withResolvers()
  const {request}=setup({send:async()=>{calls++;return pending.promise}})
  await request(login)
  const op={action:'download',id:'one'}
  const first=request(op)
  assert.equal((await request(op)).code,'BUSY')
  pending.resolve({ok:false,error:'网络中断'})
  assert.equal((await first).ok,false)
  assert.equal(calls,1)
  await request(op)
  assert.equal(calls,2)
})

test('连接设置只允许受控字段，用户不能修改管理员配置，离线不提升权限',async()=>{
  const scopes=[]
  const {request,state}=setup({localSettings:async(req,admin)=>{scopes.push(admin);return {}}})
  assert.ok((await request({action:'localSettings'})).ok)
  assert.equal((await request({action:'localSettingsPick'})).code,'AUTH_REQUIRED')
  await request(login)
  assert.equal((await request({action:'localSettings'})).ok,false)
  state.user={...alice,admin:true}
  await request({action:'localSettings'})
  state.offline=true
  assert.equal((await request({action:'localSettingsSave'})).ok,false)
  assert.deepEqual(scopes,[false,true])
})

test('写入本机配置前再次验证管理员身份，权限变化即停止',async()=>{
  const {request,state}=setup({localSettings:async(req,admin,dir,authorize)=>{
    assert.ok(admin)
    state.user={...alice,admin:false}
    return {authorized:await authorize()}
  }})
  state.user={...alice,admin:true}
  await request(login)
  const result=await request({action:'localSettingsSave',changes:{WF_OUTPUT_DIR:'/test'}})
  assert.equal(result.data.authorized,false)
})

test('打开本地库仅做一次在线校验，详情只能取自当前可见列表，部分读取失败保留列表',async()=>{
  const rows=[{uuid:'visible',version:'1.0.0',kind:'step'}]
  const {request,http}=setup({send:async payload=>{
    if(payload.action==='list')return {ok:true,data:rows}
    assert.deepEqual(payload,{action:'get',uuid:'visible',version:'1.0.0'})
    return {ok:false,error:'文件损坏'}
  }})
  await request(login)
  assert.deepEqual((await request({action:'browse',uuid:'hidden',version:'1.0.0'})).data,{items:rows,error:'文件损坏'})
  assert.equal(http.filter(x=>x.url.endsWith('/me')).length,1)
  assert.deepEqual((await request({action:'browse',kind:'assistant'})).data,{items:rows})
})

test('只合并同一账号同时发起的读取校验，后续请求和写入独立校验',async()=>{
  const {request,http,state}=setup()
  await request(login)
  await Promise.all([request({action:'get'}),request({action:'list'}),request({action:'seed'})])
  assert.equal(http.filter(x=>x.url.endsWith('/me')).length,2)
  state.status=403
  assert.equal((await request({action:'get'})).code,'AUTH_REQUIRED')
})

const cancel={action:'llmCancel'}
test('只转发进行中渐进式生成的阶段和计数，忽略取消或完成后迟到的通知',async t=>{
  const events=[],started=Promise.withResolvers()
  const {request}=setup({onModelProgress:event=>events.push(event)})
  const plan={phase:'plan',calls:1,completed:0,total:0}
  const implement={phase:'implement',calls:2,completed:0,total:1}
  let finished
  t.mock.method(llm,'compose',async(req,_read,_current,_env,_prompts,signal,report)=>{
    if(req.action!=='llmGenerate'||!req.progressive){
      assert.equal(report,undefined)
      return {}
    }
    report({...plan,code:'不要发送',instructions:['私人需求']})
    report({...plan,phase:'其他信息'})
    report({...plan,completed:1})
    report({...plan,calls:'隐藏内容'})
    if(req.wait){
      started.resolve(report)
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    }else finished=report
    report(implement)
    return {}
  })
  await request(login)
  for(const action of ['llmPreview','llmValidate','llmGenerate']){
    assert.ok((await request({action,progressive:action!=='llmGenerate'})).ok)
  }
  const req={action:'llmGenerate',progressive:true}
  const pending=request({...req,wait:true})
  const cancelled=await started.promise
  assert.deepEqual(events,[plan])
  assert.ok((await request(cancel)).ok)
  assert.equal((await pending).code,'CANCELLED')
  assert.ok((await request(req)).ok)
  cancelled(implement)
  finished(implement)
  assert.deepEqual(events,[plan,plan,implement])
})

function generationSetup(t,fetchModel,options={}){
  t.mock.method(globalThis,'fetch',fetchModel)
  const workspace=setup({
    home:path.join(tmpdir(),randomUUID()),
    llmEnv:{WF_LLM_BASE_URL:'http://127.0.0.1:1/v1'},...options
  })
  async function preview(){
    const req={kind:'step',turns:['整理标题']}
    const reply=await workspace.request({...req,action:'llmPreview'})
    assert.ok(reply.ok,reply.error)
    return {...req,action:'llmGenerate',digest:reply.data.digest,consent:true,allowRetry:true}
  }
  return {...workspace,preview}
}

test('取消生成只中止当前请求，无需联网，保留授权检查与防连点，结束后可重试',async t=>{
  const started=Promise.withResolvers()
  let calls=0
  const {request,http,sent,preview}=generationSetup(t,async(_url,{signal})=>{
    if(++calls===1){
      started.resolve(signal)
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
    }
    return Response.json({choices:[{message:{content:'{"question":"请说明输出格式。"}'}}]})
  })
  assert.equal((await request(cancel)).code,'AUTH_REQUIRED')
  await request(login)
  const generate=await preview()
  assert.deepEqual(await request(cancel),{ok:true,data:false})
  assert.match((await request({...generate,consent:false})).error,/确认/)
  assert.equal(calls,0)
  const pending=request(generate)
  const signal=await started.promise
  const count=http.length
  assert.equal((await request(generate)).code,'BUSY')
  assert.equal((await request({action:'localSettingsSave'})).code,'BUSY')
  assert.deepEqual(await request(cancel),{ok:true,data:true})
  assert.ok(signal.aborted)
  assert.deepEqual(await request(cancel),{ok:true,data:false})
  const result=await pending
  assert.equal(result.code,'CANCELLED')
  assert.match(result.error,/仍可能产生费用/)
  assert.equal(http.length,count)
  assert.equal(sent.length,0)
  assert.equal(calls,1)
  assert.ok((await request(generate)).ok)
  assert.equal(calls,2)
})

test('校验账号时可立即取消生成，不能降级为离线后继续请求模型',async t=>{
  const checks=[]
  let calls=0
  const {request}=generationSetup(t,async()=>{calls++},{
    async fetchImpl(url,{signal}){
      if(url.endsWith('/login'))return Response.json({user:alice,token:'test'})
      checks.push(signal)
      return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
    }
  })
  await request(login)
  const pending=request({action:'llmGenerate',kind:'step',turns:['整理标题']})
  assert.deepEqual(await request(cancel),{ok:true,data:true})
  assert.equal(checks.length,1)
  assert.ok(checks[0].aborted)
  assert.equal((await pending).code,'CANCELLED')
  assert.equal(calls,0)
})

test('等待本机候选时可取消，迟到的读取结果不会继续触发网络请求',async t=>{
  const started=Promise.withResolvers(),late=Promise.withResolvers()
  let calls=0
  const {request,http}=generationSetup(t,async()=>{calls++},{
    send(req){started.resolve(req);return late.promise}
  })
  await request(login)
  const pending=request({action:'llmGenerate',kind:'workflow',turns:['整理标题'],consent:true})
  assert.equal((await started.promise).action,'llmCandidates')
  const count=http.length
  assert.deepEqual(await request(cancel),{ok:true,data:true})
  assert.equal((await pending).code,'CANCELLED')
  late.resolve({ok:true,data:[]})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(http.length,count)
  assert.equal(calls,0)
})

test('退出时中止旧账号生成，未返回的旧请求不阻塞或清除新会话的生成',async t=>{
  const tasks=[0,1].map(()=>({started:Promise.withResolvers(),reply:Promise.withResolvers()}))
  let calls=0
  const {request,state,preview}=generationSetup(t,async(_url,{signal})=>{
    const task=tasks[calls++]
    task.started.resolve(signal)
    return task.reply.promise // Simulate a late response even after abort.
  })
  await request(login)
  const old=request(await preview())
  const first=await tasks[0].started.promise
  await request({action:'logout'})
  assert.ok(first.aborted)
  state.user=bob
  await request({...login,login:'bob'})
  const generate=await preview()
  const next=request(generate)
  const second=await tasks[1].started.promise
  tasks[0].reply.resolve(Response.json({choices:[]}))
  assert.equal((await old).code,'AUTH_REQUIRED')
  assert.equal((await request(generate)).code,'BUSY')
  assert.ok(!second.aborted)
  assert.deepEqual(await request(cancel),{ok:true,data:true})
  assert.ok(second.aborted)
  tasks[1].reply.resolve(Response.json({choices:[]}))
  assert.equal((await next).code,'CANCELLED')
})
