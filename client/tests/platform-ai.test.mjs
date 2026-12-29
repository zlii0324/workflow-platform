import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {tmpdir} from 'node:os'
import {randomUUID} from 'node:crypto'
import {createWorkspace} from '../workspace.cjs'

const login={action:'login',login:'operator',password:'fixture'}
const turns=['请运行订单核对助手','只看上个月']
const paths={directory:'/fixture/项目 A',executable:'/fixture/bin/opencode'}
const command={action:'cliRun',...paths,prompt:'检查工作目录中的报表',consent:true}

// All three boundaries (account service, model and local process) stay in memory.
async function setup(t,signedIn=true){
  const user={uuid:randomUUID(),login:login.login,is_active:true}
  const env={WF_LLM_BASE_URL:'http://127.0.0.1:1/v1',WF_LLM_MODEL:'glm-5.3',WF_LLM_API_KEY:'fixture_model_key'}
  const state={status:200,answer:{action:'run',reply:'请选择助手。',query:'订单核对助手'}}
  const models=[],effects=[],picks=[],reviews=[],runs=[]
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    models.push({url,body:JSON.parse(options.body),headers:options.headers})
    if(state.model)return state.model(options.signal)
    const content=typeof state.answer==='string'?state.answer:JSON.stringify(state.answer)
    return Response.json({choices:[{message:{content}}]})
  })
  const cli={
    async pick(field){picks.push(field);return paths[field]},
    async confirm(params){reviews.push(params);return true},
    async run(params){runs.push(params);return {text:'检查完成',stderr:'private'}}
  }
  const workspace=createWorkspace({
    url:'http://127.0.0.1:8012',home:path.join(tmpdir(),randomUUID()),llmEnv:env,cli,
    async fetchImpl(url,options){
      if(state.verify&&url.endsWith('/me'))return state.verify(options.signal)
      if(state.offline)throw Error('offline')
      return Response.json({user,token:'fixture_session'},{status:state.status})
    },
    async send(req){effects.push(req);return {ok:true,data:[]}},
    async confirmRun(req){effects.push(req);return true}
  })
  const {request}=workspace
  if(signedIn)assert.equal((await request(login)).ok,true)
  async function preview(){
    const result=await request({action:'llmAssistPreview',turns})
    assert.equal(result.ok,true,result.error)
    return {action:'llmAssist',turns,digest:result.data.digest,consent:true}
  }
  async function select(){
    for(const field of Object.keys(paths))assert.equal((await request({action:'cliPick',field})).ok,true)
    assert.deepEqual(await request({action:'cliPaths'}),{ok:true,data:paths})
  }
  return {...workspace,state,env,models,effects,cli,picks,reviews,runs,preview,select}
}

test('未登录拒绝平台 AI 对话、选取路径和调用 OpenCode，认证失效时丢弃预览',async t=>{
  const {request,state,preview,models,picks,reviews,runs}=await setup(t,false)
  for(const action of ['llmAssistPreview','llmAssist','cliPaths','cliPick','cliRun']){
    assert.equal((await request({...command,turns,action,field:'directory',token:'forged'})).code,'AUTH_REQUIRED')
  }
  await request(login)
  const submit=await preview()
  state.status=401
  assert.equal((await request(submit)).code,'AUTH_REQUIRED')
  assert.deepEqual([...models,...picks,...reviews,...runs],[])
})

test('平台 AI 仅发送已预览的用户原话，所有路由都只返回建议，不自动读取、执行或保存',async t=>{
  const {request,state,models,effects,picks,reviews,runs,env}=await setup(t)
  const extra={model:'forged',endpoint:'https://invalid.example',messages:[{content:'private'}],
    inputs:{value:'private'},catalog:['private'],code:'private',token:'forged',...paths}
  const {data}=await request({action:'llmAssistPreview',turns,...extra})
  assert.deepEqual(data,{model:env.WF_LLM_MODEL,endpoint:env.WF_LLM_BASE_URL+'/chat/completions',digest:data.digest})
  assert.match(data.digest,/^[0-9a-f]{64}$/)
  assert.equal(models.length,0)
  for(const action of ['reply','run','assistant','workflow','step','resident','opencode']){
    state.answer.action=action
    const result=await request({action:'llmAssist',turns,consent:true,digest:data.digest,...extra})
    assert.deepEqual(result,{ok:true,data:state.answer})
    const {url,body,headers}=models.at(-1)
    assert.equal(url,data.endpoint)
    assert.equal(headers.Authorization,'Bearer '+env.WF_LLM_API_KEY)
    assert.equal(body.model,data.model)
    assert.deepEqual(body.messages.map(m=>m.role),['system','user'])
    assert.deepEqual(JSON.parse(body.messages[1].content),turns)
    assert.doesNotMatch(JSON.stringify(body),/private|fixture_|forged/)
  }
  assert.equal(models.length,7)
  assert.deepEqual([...effects,...picks,...reviews,...runs],[])
})

test('原话、模型配置、会话变化或未明确授权时，旧摘要不能发送请求',async t=>{
  const {request,preview,models,env}=await setup(t)
  const submit=await preview()
  for(const change of [{consent:false},{consent:'true'},{digest:'bad'},{turns:['改为启动监听助手']}]){
    assert.equal((await request({...submit,...change})).ok,false)
  }
  const model=env.WF_LLM_MODEL
  env.WF_LLM_MODEL='DeepSeek-V4.1-Flash'
  assert.equal((await request(submit)).ok,false)
  env.WF_LLM_MODEL=model
  await request({action:'logout'})
  await request(login)
  assert.equal((await request(submit)).ok,false)
  assert.equal(models.length,0)
  assert.equal((await request(await preview())).ok,true)
})

test('敏感内容不预览，模型不能捏造搜索词、附带命令或切换到未定义的路由',async t=>{
  const {request,preview,state,models,effects,runs,env}=await setup(t)
  for(const turns of [[],[' '],['/tmp/document.csv'],[env.WF_LLM_API_KEY],['密码=fixture'],['a'.repeat(4001)]]){
    assert.equal((await request({action:'llmAssistPreview',turns})).ok,false)
  }
  const submit=await preview()
  state.answer.query='模型杜撰的助手名'
  assert.equal((await request(submit)).data.query,'')
  for(const value of ['invalid JSON',{action:'cliRun',reply:'run'},{action:'reply',reply:' '},
    {action:'opencode',reply:'run',command:'forged'},{action:'reply',reply:env.WF_LLM_API_KEY}]){
    state.answer=value
    const result=await request(submit)
    assert.equal(result.ok,false)
    assert.doesNotMatch(result.error,/fixture_model_key/)
  }
  assert.equal(models.length,6)
  assert.deepEqual([...effects,...runs],[])
})

function waitForAbort(signal){
  return new Promise((_,reject)=>signal.addEventListener('abort',()=>{
    reject(Object.assign(Error('已取消'),{code:'CANCELLED'}))
  },{once:true}))
}

test('对话与资源生成互斥，取消中断模型请求并允许重新提交',async t=>{
  const {request,preview,state,models}=await setup(t)
  const submit=await preview()
  const started=Promise.withResolvers()
  state.model=signal=>{started.resolve(signal);return waitForAbort(signal)}
  const pending=request(submit)
  const signal=await started.promise
  assert.equal((await request(submit)).code,'BUSY')
  assert.equal((await request({action:'llmGenerate'})).code,'BUSY')
  assert.deepEqual(await request({action:'llmCancel'}),{ok:true,data:true})
  assert.equal((await pending).code,'CANCELLED')
  assert.equal(signal.aborted,true)
  assert.equal(models.length,1)
  state.model=null
  assert.equal((await request(submit)).ok,true)
  assert.deepEqual(await request({action:'llmCancel'}),{ok:true,data:false})
})

test('CLI 只接受本次会话由系统选取的原始路径，拒绝路径替换和无效授权',async t=>{
  const {request,select,picks,reviews,runs}=await setup(t)
  assert.equal((await request(command)).ok,false)
  assert.equal((await request({action:'cliPick',field:'prompt'})).ok,false)
  assert.deepEqual(picks,[])
  await select()
  for(const change of [{directory:paths.directory+'/..'},{directory:''},{executable:'opencode'},
    {consent:1},{consent:false},{prompt:' '},{prompt:'a\0b'},{prompt:'a\u202eb'},{prompt:'中'.repeat(11000)}]){
    assert.equal((await request({...command,...change,confirmed:true})).ok,false)
  }
  await request({action:'logout'})
  await request(login)
  assert.deepEqual((await request({action:'cliPaths'})).data,{directory:'',executable:'opencode'})
  assert.equal((await request(command)).ok,false)
  assert.deepEqual([...reviews,...runs],[])
})

test('CLI 系统确认后仍校验登录状态，拒绝、断网、会话撤销均不启动',async t=>{
  const {request,select,cli,state,runs}=await setup(t)
  await select()
  cli.confirm=async()=>false
  assert.equal((await request(command)).ok,false)
  cli.confirm=async()=>{state.offline=true;return true}
  assert.equal((await request(command)).code,'UNAVAILABLE')
  cli.confirm=async()=>{state.offline=false;state.status=403;return true}
  assert.equal((await request(command)).code,'AUTH_REQUIRED')
  assert.equal((await request({action:'cliPaths'})).code,'AUTH_REQUIRED')
  assert.deepEqual(runs,[])
})

test('CLI 选择、确认和运行防连点，只传递确认过的参数，只返回最终文本',async t=>{
  const {request,select,reviews,runs,picks,cliRunning}=await setup(t)
  await select()
  const pick={action:'cliPick',field:'directory'}
  const picking=request(pick)
  const duplicatePick=request(pick)
  const premature=request(command)
  assert.equal((await picking).ok,true)
  assert.equal((await duplicatePick).code,'BUSY')
  assert.equal((await premature).code,'BUSY')
  assert.equal(picks.length,3)
  const forged={...command,args:['extra'],env:{secret:'private'},signal:'forged',cwd:'other'}
  const pending=request(forged)
  assert.equal(cliRunning(),true)
  const duplicate=request(forged)
  const change=request(pick)
  assert.equal((await duplicate).code,'BUSY')
  assert.equal((await change).code,'BUSY')
  assert.deepEqual(await pending,{ok:true,data:{text:'检查完成'}})
  assert.equal(cliRunning(),false)
  assert.deepEqual(reviews,[{...paths,prompt:command.prompt}])
  assert.equal(runs.length,1)
  const {signal,...params}=runs[0]
  assert.ok(signal instanceof AbortSignal)
  assert.deepEqual(params,reviews[0])
})

test('验证登录过程中取消 CLI 不会误报断网或尝试执行',async t=>{
  const {request,select,state,runs}=await setup(t)
  await select()
  const started=Promise.withResolvers()
  state.verify=signal=>{started.resolve();return waitForAbort(signal)}
  const pending=request(command)
  await started.promise
  assert.equal((await request({action:'cliCancel'})).data,true)
  assert.equal((await pending).code,'CANCELLED')
  assert.deepEqual(runs,[])
  state.verify=null
  assert.equal((await request({action:'session'})).ok,true)
})

test('CLI 确认中取消阻止启动，运行中取消或退出账号会中断任务并清除锁',async t=>{
  const {request,select,cli,cliRunning,runs}=await setup(t)
  await select()
  const decision=Promise.withResolvers()
  cli.confirm=()=>decision.promise
  const reviewing=request(command)
  assert.deepEqual(await request({action:'cliCancel'}),{ok:true,data:true})
  decision.resolve(true)
  assert.equal((await reviewing).ok,false)
  assert.deepEqual(runs,[])
  for(const action of ['cliCancel','logout']){
    const started=Promise.withResolvers()
    cli.run=({signal})=>{started.resolve(signal);return waitForAbort(signal)}
    const pending=request(command)
    const signal=await started.promise
    assert.equal((await request(command)).code,'BUSY')
    assert.equal((await request({action})).ok,true)
    assert.equal(signal.aborted,true)
    const result=await pending
    assert.equal(result.ok,false)
    if(action==='logout')assert.equal(result.code,'AUTH_REQUIRED')
    else assert.match(result.error,/CANCELLED/)
    assert.equal(cliRunning(),false)
  }
})
