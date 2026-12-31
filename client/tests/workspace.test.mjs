import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {setImmediate as settle} from 'node:timers/promises'
import {createWorkspace} from '../workspace.cjs'
import {readActions} from '../reader.cjs'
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
      if (url.endsWith('/session/refresh')&&state.refresh)return state.refresh(req)
      if (url.endsWith('/login')&&state.refresh)
        return Response.json({user:state.user,token:'access0',refresh_token:'renew0'})
      return Response.json({user:state.user,token:'private'},{status:state.status})
    },
    async send(req,dir) { sent.push({req,dir}); return {ok:true,data:[]} },
    confirmRun:async()=>true,
    ...options
  })
  return {...workspace,http,sent,state}
}

const minute=60000
const refreshed=(index=1,user=alice)=>Response.json({user,token:'access'+index,refresh_token:'renew'+index})
test('主进程独立跨小时续期，长任务、MCP 和后台助手使用同一会话，注销后停止',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const started=Promise.withResolvers(),done=Promise.withResolvers(),renewals=[]
  let n=0,closed=0
  const {request,state,http,sent}=setup({
    residents:{attach(){},detach(){},halt(){},renew:(dir,until)=>renewals.push([path.basename(dir),until])},
    mcp:{bind(access){if(!access)closed++}},
    dispatchEngine:async req=>{
      sent.push(req)
      if(req.action==='run'){started.resolve();await done.promise}
      return {ok:true,data:[]}
    }
  })
  state.refresh=()=>refreshed(++n)
  assert.deepEqual(await request(login),{ok:true,data:alice})
  assert.equal(http[0].headers['X-Workflow-Desktop'],'1')
  const running=request({action:'run'})
  await started.promise
  for(let i=1;i<=3;i++){
    t.mock.timers.tick(50*minute)
    await settle()
    assert.equal(n,i)
    assert.deepEqual(renewals.at(-1),[alice.uuid,Date.now()+60*minute])
    assert.equal(http.at(-1).method,'POST')
    assert.equal(http.at(-1).headers.Authorization,'Bearer renew'+(i-1))
    assert.deepEqual(JSON.parse(http.at(-1).body),{})
  }
  done.resolve()
  assert.equal((await running).ok,true)
  assert.equal(closed,0)
  assert.equal((await request({action:'library'})).ok,true)
  assert.equal(sent.at(-1).connection.token,'access3')
  assert.doesNotMatch(JSON.stringify(sent),/renew|test pwd/)
  await request({action:'logout'})
  assert.equal(closed,1)
  assert.equal(http.at(-1).headers.Authorization,'Bearer access3')
  t.mock.timers.tick(100*minute)
  await settle()
  assert.equal(n,3)
})

test('从休眠恢复与多个请求共用一次续期，短暂断网不丢失账号，过期后等待联网',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const {request,state,resume,http,sent}=setup()
  const response=Promise.withResolvers()
  state.refresh=()=>response.promise
  await request(login)
  state.offline=true
  t.mock.timers.tick(50*minute)
  await settle()
  assert.equal((await request({action:'session'})).data.offline,true)
  t.mock.timers.setTime(120*minute)
  assert.equal((await request({action:'draftGet'})).code,'UNAVAILABLE')
  assert.equal(sent.length,0)
  state.offline=false
  const count=http.length
  const results=[resume(),request({action:'session'}),request({action:'list'}),request({action:'draftGet'})]
  assert.equal(http.length,count+1)
  response.resolve(refreshed())
  for(const r of await Promise.all(results))assert.equal(r.ok,true)
  assert.equal(http.at(-1).headers.Authorization,'Bearer access1')
  assert.equal(sent.length,2)
  await request({action:'logout'})
})

test('续期失败自动重试，注销或身份不匹配时不会恢复已失效的会话',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  for(const failure of [()=>new Response(null,{status:401}),()=>new Response(null,{status:403}),()=>refreshed(1,bob)]){
    const {request,state}=setup()
    state.refresh=()=>new Response(null,{status:503})
    await request(login)
    t.mock.timers.tick(50*minute)
    await settle()
    assert.equal((await request({action:'session'})).data.uuid,alice.uuid)
    state.refresh=failure
    t.mock.timers.tick(30000)
    await settle()
    assert.equal((await request({action:'session'})).data,null)
  }
})

test('退出和切换账号后丢弃旧续期结果，休眠后退出仍撤销原会话',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const {request,state,http,resume}=setup()
  const response=Promise.withResolvers()
  state.refresh=()=>response.promise
  await request(login)
  t.mock.timers.setTime(51*minute)
  const pending=resume()
  const signal=http.at(-1).signal
  await request({action:'logout'})
  assert.equal(signal.aborted,true)
  state.user=bob
  await request({...login,login:'bob'})
  response.resolve(refreshed())
  assert.equal((await pending).code,'AUTH_REQUIRED')
  assert.deepEqual((await request({action:'session'})).data,bob)
  state.refresh=()=>refreshed(2,bob)
  t.mock.timers.setTime(180*minute)
  await request({action:'logout'})
  assert.equal(http.at(-1).headers.Authorization,'Bearer access2')
  assert.equal((await request({action:'session'})).data,null)
})

test('未登录和凭据错误均不能访问工作区',async()=>{
  const {request,sent,http,state}=setup()
  assert.deepEqual(await request({action:'session'}),{ok:true,data:null})
  for (const action of ['list','save','get','run']) {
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
    assert.equal((await request({action:'save'})).code,'AUTH_REQUIRED')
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

test('桌面端拒绝旧的载入示例请求，不访问本地资源或远端服务',async()=>{
  const {request,sent,http}=setup()
  await request(login)
  const prior=http.length
  for(const args of [{},{demo:'title'},{demo:'quality'},{demo:'excel'},{demo:'all',confirmed:true}]){
    assert.deepEqual(await request({action:'seed',...args}),{ok:false,error:'拒绝请求'})
  }
  assert.equal(sent.length,0)
  assert.equal(http.length,prior)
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

test('正则校验只接受表达式，登录后离线走本机只读引擎，不向 MCP 开放',async()=>{
  let external
  const received=[]
  const {request,http,state,sent}=setup({
    mcp:{bind(access){external=access}},
    dispatchEngine:async(req,dir)=>{
      received.push({req,dir})
      return req.pattern==='('?{ok:false,error:'正则表达式无效'}:{ok:true,data:true}
    }
  })
  const action='validateRegex'
  assert(readActions.has(action))
  const valid={action,pattern:'📝'.repeat(1024)}
  assert.equal((await request(valid)).code,'AUTH_REQUIRED')
  await request(login)
  state.offline=true
  assert.equal((await external(valid,new AbortController().signal)).code,'AUTH_REQUIRED')
  for(const invalid of [{action},{action,pattern:''},{action,pattern:['a']},
    {action,pattern:'📝'.repeat(1025)},{...valid,output:'邮件内容'}]){
    assert.equal((await request(invalid)).ok,false)
  }
  assert.equal(received.length,0)
  assert.deepEqual(await request(valid),{ok:true,data:true})
  assert.deepEqual(await request({action,pattern:'('}),{ok:false,error:'正则表达式无效'})
  assert.deepEqual(received.map(r=>r.req),[valid,{action,pattern:'('}])
  assert.ok(received.every(r=>path.basename(r.dir)===alice.uuid))
  assert.equal(sent.length,0)
  assert.equal(http.length,1)
})

test('退出后丢弃未完成的正则校验结果',async()=>{
  const result=Promise.withResolvers()
  const {request}=setup({dispatchEngine:()=>result.promise})
  await request(login)
  const pending=request({action:'validateRegex',pattern:'正文'})
  await request({action:'logout'})
  result.resolve({ok:true,data:true})
  assert.equal((await pending).code,'AUTH_REQUIRED')
})

test('浏览时一并取回空分类，单独 list 和 MCP 查询仍只返回资源',async()=>{
  const item={uuid:'visible',version:'1.0.0',kind:'step'}
  const catalog={items:[item],categories:['暂未使用']}
  let external
  const {request}=setup({
    mcp:{bind(access){external=access}},
    send:async req=>{
      assert.equal(req.action==='list'||req.action==='get',true)
      return {ok:true,data:req.action==='get'?item:req.includeCategories?catalog:catalog.items}
    }
  })
  await request(login)
  assert.deepEqual((await request({action:'browse',kind:'assistant'})).data,catalog)
  assert.deepEqual((await request({action:'browse',kind:'step'})).data,{...catalog,detail:item})
  assert.deepEqual((await request({action:'list'})).data,catalog.items)
  assert.deepEqual((await external({action:'list',includeCategories:true},new AbortController().signal)).data,catalog.items)
})

test('分类操作只允许本机已登录的账号，离线可写，核对删除范围并过滤附加字段',async()=>{
  const catalog={items:[],categories:['月报']}
  const requests=[]
  let external
  const {request,state}=setup({
    mcp:{bind(access){external=access}},
    send:async(req,dir)=>{requests.push({req,dir});return {ok:true,data:catalog}}
  })
  const ref={uuid:'item',version:'1.0.0'}
  const extra={connection:{token:'other'},dir:'other',spec:{code:'anything'}}
  const create={action:'categoryCreate',name:' 月报 ',...extra}
  const remove={action:'categoryDelete',name:'月报',expected:[{...ref,...extra}],...extra}
  assert.equal((await request(create)).code,'AUTH_REQUIRED')
  await request(login)
  for(const req of [create,remove])assert.equal((await external(req,new AbortController().signal)).code,'AUTH_REQUIRED')
  state.offline=true
  assert.equal((await request({...create,name:' '})).ok,false)
  assert.equal((await request({...remove,expected:undefined})).ok,false)
  assert.equal((await request({...remove,expected:[null]})).ok,false)
  assert.deepEqual((await request(create)).data,catalog)
  assert.deepEqual((await request(remove)).data,catalog)
  assert.deepEqual(requests.map(x=>x.req),[
    {action:'categoryCreate',name:'月报'},
    {action:'categoryDelete',name:'月报',expected:[ref]}
  ])
  assert.ok(requests.every(x=>path.basename(x.dir)===alice.uuid))
})

test('分类写入防连点，跨账号的迟到结果会被丢弃',async()=>{
  const started=Promise.withResolvers(),reply=Promise.withResolvers()
  const {request,state}=setup({send:async req=>{started.resolve(req);return reply.promise}})
  await request(login)
  const remove={action:'categoryDelete',name:'月报',expected:[]}
  const result=request(remove)
  assert.deepEqual(await started.promise,remove)
  assert.equal((await request(remove)).code,'BUSY')
  assert.equal((await request({action:'categoryCreate',name:'月报'})).code,'BUSY')
  await request({action:'logout'})
  state.user=bob
  await request({...login,login:bob.login})
  reply.resolve({ok:true,data:{items:[],categories:['私人分类']}})
  assert.equal((await result).code,'AUTH_REQUIRED')
})

test('删除资源仅向当前账号本地库发送明确选定的版本，拒绝外部和重复请求',async()=>{
  const started=Promise.withResolvers(),reply=Promise.withResolvers()
  let external
  const {request,state}=setup({
    mcp:{bind(access){external=access}},
    send:async(req,dir)=>{started.resolve({req,dir});return reply.promise}
  })
  const remove={action:'resourceDelete',uuid:randomUUID(),version:'1.0.0'}
  assert.equal((await request(remove)).code,'AUTH_REQUIRED')
  await request(login)
  assert.equal((await external(remove,new AbortController().signal)).code,'AUTH_REQUIRED')
  state.offline=true
  assert.equal((await request({...remove,version:undefined})).ok,false)
  assert.equal((await request({...remove,uuid:' '})).ok,false)
  const pending=request({...remove,dir:'other',connection:{token:'other'},force:true,remote:true})
  const {req,dir}=await started.promise
  assert.deepEqual(req,remove)
  assert.equal(path.basename(dir),alice.uuid)
  assert.equal((await request(remove)).code,'BUSY')
  assert.equal((await request({action:'categoryDelete',name:'月报',expected:[]})).code,'BUSY')
  reply.resolve({ok:true,data:null})
  assert.deepEqual(await pending,{ok:true,data:null})
})

test('运行中的长期助手及监听步骤不能删除，等待启动和停止期间也不可删除',async()=>{
  const job={uuid:randomUUID(),step:{uuid:randomUUID()},version:'1.0.0'}
  const starting=Promise.withResolvers(),started=Promise.withResolvers()
  const {request,sent}=setup({residents:{
    attach(){},list(dir){assert.equal(path.basename(dir),alice.uuid);return [job]},
    start(){starting.resolve();return started.promise}
  }})
  await request(login)
  const remove=uuid=>request({action:'resourceDelete',uuid,version:'1.0.1'})
  const launch=request({action:'residentStart',uuid:job.uuid})
  await starting.promise
  assert.equal((await remove(job.uuid)).code,'BUSY')
  started.resolve()
  await launch
  for(const status of ['starting','running','waiting','exiting','stopping']){
    job.status=status
    for(const uuid of [job.uuid,job.step.uuid])assert.match((await remove(uuid)).error,/长期运行助手/)
  }
  assert.equal(sent.length,0)
  assert.ok((await remove(randomUUID())).ok)
  job.status='stopped'
  assert.ok((await remove(job.uuid)).ok)
})

test('只合并同一账号同时发起的读取校验，后续请求和写入独立校验',async()=>{
  const {request,http,state}=setup()
  await request(login)
  await Promise.all([request({action:'get'}),request({action:'list'}),request({action:'save'})])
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

test('本次统一授权的摘要只能来自主进程，渲染进程不能跳过关键操作确认',async()=>{
  const req={action:'run',uuid:'local',version:'1.0.0',approvedHashes:['forged'],loop:true}
  for(const approval of [true,{scope:['reviewed']}]){
    const {request,sent}=setup({confirmRun:async()=>approval})
    await request(login)
    assert.equal((await request(req)).ok,true)
    assert.deepEqual(sent[0].req.approvedHashes,approval.scope)
    assert.equal(sent[0].req.loop,undefined)
  }
})
