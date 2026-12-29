import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {mkdtempSync,readFileSync,readdirSync,rmSync,statSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createWorkspace} from '../workspace.cjs'

const users={
  alice:{login:'alice',uuid:'08e82bec-6167-4c85-9e4a-308ae30d0738',is_active:true},
  bob:{login:'bob',uuid:'f800546d-aa2b-46b2-8fb6-65342d90c560',is_active:true}
}
const personal='test-personal-credential-01', replacement='test-replacement-credential-02'
const device='test-device-credential-03'
const form={model:'intranet-model',profile:'compatible',baseUrl:'http://127.0.0.1:9/v1'}

function noSecrets(value){
  for(const key of [personal,replacement,device]){
    assert.ok(!value.includes(key),'密钥不得出现在 IPC 回执、业务请求或本地明文文件中')
  }
}

function setup(t,llmEnv={}){
  const home=mkdtempSync(join(tmpdir(),'workflow-ai-settings-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const state={available:true,approve:async()=>true,expired:false}, vault=new Map()
  const hosts=[],sent=[],http=[]
  // Mock an opaque OS key store shared by successive main-process instances.
  const safeStorage={
    isEncryptionAvailable:()=>state.available,
    encryptString(value){
      assert.ok(state.available)
      const id='protected-'+vault.size
      vault.set(id,value)
      return Buffer.from(id)
    },
    decryptString(bytes){
      assert.ok(Buffer.isBuffer(bytes))
      assert.ok(vault.has(bytes.toString()))
      return vault.get(bytes.toString())
    }
  }
  const files=()=>readdirSync(home,{recursive:true}).map(p=>join(home,p)).filter(p=>statSync(p).isFile())
  function checkPrivacy(){
    noSecrets(JSON.stringify({sent,http,hosts}))
    for(const file of files())noSecrets(readFileSync(file,'utf8'))
  }
  let workspace
  function restart(url='http://127.0.0.1:8012'){
    let user
    workspace=createWorkspace({
      url,home,safeStorage,llmEnv,
      confirmHost:async hostname=>{hosts.push(hostname);return state.approve(hostname)},
      confirmRun:async()=>true,
      send:async (req,dir)=>{sent.push({req,dir});return {ok:true,data:[]}},
      async fetchImpl(url,req){
        http.push({url,...req})
        if(url.endsWith('/login'))user=users[JSON.parse(req.body).login]
        if(url.endsWith('/me')&&state.expired)return Response.json({},{status:401})
        if(url.endsWith('/prompts'))return Response.json({items:[]})
        return Response.json({user,token:'session-token'})
      }
    })
  }
  restart()
  async function request(action,fields={}){
    const reply=await workspace.request({action,...fields})
    noSecrets(JSON.stringify(reply))
    checkPrivacy()
    return reply
  }
  async function ok(action,fields){
    const result=await request(action,fields)
    assert.equal(result.ok,true,result.error)
    return result.data
  }
  const login=(login='alice')=>ok('login',{login,password:'test-password'})
  return {ok,request,login,restart,files,hosts,sent,state,vault}
}

async function model(t){
  const calls=[]
  const server=createServer(async (req,res)=>{
    let raw=''
    for await(const chunk of req)raw+=chunk
    calls.push({url:req.url,authorization:req.headers.authorization,body:JSON.parse(raw)})
    res.writeHead(200,{'Content-Type':'application/json'})
    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'OK'}}]}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  return {calls,config:{...form,baseUrl:'http://127.0.0.1:'+server.address().port+'/v1'}}
}

test('未登录或会话失效均禁止读取、修改、测试和重置个人 AI 配置',async t=>{
  const {request,login,state,files,sent}=setup(t)
  for(const action of ['llmSettings','llmSettingsSave','llmSettingsTest','llmSettingsReset']){
    assert.equal((await request(action,form)).code,'AUTH_REQUIRED')
    await login()
    state.expired=true
    assert.equal((await request(action,form)).code,'AUTH_REQUIRED')
    state.expired=false
  }
  assert.deepEqual(files(),[])
  assert.deepEqual(sent,[])
})

test('普通用户的密钥加密保存，配置按账号与登录服务隔离，保存后预览立即生效',async t=>{
  const {config,calls}=await model(t)
  const device={WF_LLM_TIMEOUT_SECONDS:'1200'}
  const {login,ok,restart,files,sent,vault}=setup(t,device)
  await login()
  const defaults=await ok('llmSettings')
  assert.equal(defaults.custom,false)
  assert.equal(defaults.canStoreKey,true)
  await ok('llmSettingsSave',{...config,apiKey:personal})
  assert.ok(files().length&&vault.size)
  const saved=await ok('llmSettings')
  assert.deepEqual(saved,{...config,allowedHosts:[],hasKey:true,custom:true,canStoreKey:true})
  const preview=await ok('llmPreview',{kind:'step',turns:['整理工单摘要']})
  assert.equal(preview.settings.endpoint,config.baseUrl+'/chat/completions')
  assert.equal(preview.body.model,config.model)
  assert.equal(preview.timeoutSeconds,1200)
  device.WF_LLM_TIMEOUT_SECONDS='2700'
  const updated=await ok('llmPreview',{kind:'step',turns:['整理工单摘要']})
  assert.equal(updated.timeoutSeconds,2700)
  assert.notEqual(updated.digest,preview.digest)
  assert.deepEqual(updated.body,preview.body)
  assert.equal(calls.length,0)
  await ok('list')
  await ok('run',{uuid:'test',version:'1.0.0',inputs:{}})
  assert.deepEqual(sent.map(x=>x.req.action),['list','run'])
  await ok('logout')
  await login('bob')
  assert.deepEqual(await ok('llmSettings'),defaults)
  restart('http://127.0.0.1:8013')
  await login()
  assert.deepEqual(await ok('llmSettings'),defaults)
  restart()
  await login()
  assert.deepEqual(await ok('llmSettings'),saved)
  await ok('llmTest')
  assert.equal(calls[0].authorization,'Bearer '+personal)
})

test('清空个人密钥后不会回退到设备密钥，重置配置才恢复设备默认值',async t=>{
  const {config,calls}=await model(t)
  const {login,ok,restart}=setup(t,{
    WF_LLM_BASE_URL:config.baseUrl,WF_LLM_API_KEY:device,
    WF_LLM_MODEL:'device-model',WF_LLM_PROFILE:'auto'
  })
  await login()
  const defaults=await ok('llmSettings')
  assert.equal(defaults.hasKey,true)
  await ok('llmSettingsSave',{...config,apiKey:personal})
  await ok('llmSettingsSave',{...config,clearKey:true})
  restart()
  await login()
  assert.equal((await ok('llmSettings')).hasKey,false)
  await ok('llmTest')
  assert.equal(calls[0].authorization,undefined)
  await ok('llmSettingsReset')
  assert.deepEqual(await ok('llmSettings'),defaults)
  await ok('llmTest')
  assert.equal(calls[1].authorization,'Bearer '+device)
  assert.equal(calls[1].body.model,'device-model')
})

test('换端点必须显式清空或替换密钥，试连只发固定短消息且不保存',async t=>{
  const first=await model(t),next=await model(t)
  const {login,request,ok}=setup(t)
  await login()
  await ok('llmSettingsSave',{...first.config,apiKey:personal})
  for(const action of ['llmSettingsSave','llmSettingsTest']){
    assert.equal((await request(action,next.config)).ok,false)
    const sameHost={...first.config,baseUrl:first.config.baseUrl+'/other'}
    assert.equal((await request(action,sameHost)).ok,false)
  }
  assert.equal(first.calls.length+next.calls.length,0)
  await ok('llmSettingsTest',{...next.config,apiKey:replacement})
  assert.deepEqual(next.calls,[{
    url:'/v1/chat/completions',authorization:'Bearer '+replacement,
    body:{model:next.config.model,stream:false,max_tokens:8,messages:[{role:'user',content:'请只回复 OK。'}]}
  }])
  assert.equal((await ok('llmSettings')).baseUrl,first.config.baseUrl)
  await ok('llmTest')
  assert.equal(first.calls[0].authorization,'Bearer '+personal)
  await ok('llmSettingsSave',{...next.config,clearKey:true})
  await ok('llmTest')
  assert.equal(next.calls[1].authorization,undefined)
})

test('设备白名单不可由用户绕过，只接受获准的 HTTPS 主机',async t=>{
  const {login,request,ok,hosts}=setup(t,{WF_LLM_ALLOWED_HOSTS:'ai.example.invalid, backup.example.invalid'})
  await login()
  assert.deepEqual((await ok('llmSettings')).allowedHosts,['ai.example.invalid','backup.example.invalid'])
  for(const baseUrl of ['https://other.invalid/v1','http://ai.example.invalid/v1','https://ai.example.invalid/v1?token=x']){
    assert.equal((await request('llmSettingsSave',{...form,baseUrl})).ok,false)
  }
  await ok('llmSettingsSave',{...form,baseUrl:'https://ai.example.invalid/v1'})
  assert.deepEqual(hosts,[])
})

test('无设备白名单时，新 HTTPS 主机须经用户确认，取消时不改配置',async t=>{
  const {login,request,ok,hosts,state}=setup(t)
  const remote={...form,baseUrl:'https://new.example.invalid/v1'}
  await login()
  state.approve=async()=>false
  assert.equal((await request('llmSettingsSave',remote)).ok,false)
  assert.equal((await ok('llmSettings')).custom,false)
  state.approve=async()=>true
  await ok('llmSettingsSave',remote)
  assert.deepEqual(hosts,['new.example.invalid','new.example.invalid'])
  const preview=await ok('llmPreview',{kind:'step',turns:['整理文本']})
  assert.equal(preview.settings.endpoint,remote.baseUrl+'/chat/completions')
})

test('系统安全存储不可用时禁止保存密钥，仍可配置无需密钥的服务',async t=>{
  const {login,request,ok,state,vault}=setup(t)
  state.available=false
  await login()
  assert.equal((await ok('llmSettings')).canStoreKey,false)
  assert.equal((await request('llmSettingsSave',{...form,apiKey:personal})).ok,false)
  assert.equal(vault.size,0)
  assert.equal((await ok('llmSettings')).custom,false)
  await ok('llmSettingsSave',form)
  assert.equal((await ok('llmSettings')).hasKey,false)
})

test('仅更新密钥也必须重新预览，旧预览不能授权新请求',async t=>{
  const {config,calls}=await model(t)
  const {ok,request,login}=setup(t)
  await login()
  await ok('llmSettingsSave',{...config,apiKey:personal})
  const input={kind:'step',turns:['合并重复工单']}
  const {digest}=await ok('llmPreview',input)
  await ok('llmSettingsSave',{...config,apiKey:replacement})
  assert.equal((await request('llmGenerate',{...input,digest,consent:true})).ok,false)
  assert.equal(calls.length,0)
  await ok('llmTest')
  assert.equal(calls[0].authorization,'Bearer '+replacement)
})

test('等待主机确认期间切换账号，迟到的确认不得保存设置',async t=>{
  const {ok,request,login,files,state}=setup(t)
  const opened=Promise.withResolvers(),consent=Promise.withResolvers()
  state.approve=async()=>{opened.resolve();return consent.promise}
  await login()
  const pending=request('llmSettingsSave',{...form,baseUrl:'https://new.example.invalid/v1',apiKey:personal})
  await opened.promise
  await ok('logout')
  await login('bob')
  consent.resolve(true)
  assert.equal((await pending).ok,false)
  assert.equal((await ok('llmSettings')).custom,false)
  assert.deepEqual(files(),[])
})

test('OpenCode 只读取首个 provider 的指定字段，暂存密钥不跨 IPC 或跟随新主机',async t=>{
  const {createAiSettings}=await import('../ai-settings.cjs')
  const {mkdirSync,writeFileSync}=await import('node:fs')
  const home=mkdtempSync(join(tmpdir(),'workflow-opencode-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const dir=join(home,'.config','opencode')
  mkdirSync(dir,{recursive:true})
  const file=join(dir,'opencode.json')
  const vault=[]
  const settings=createAiSettings({dir:join(home,'site','user'),openCodeHome:home,confirmHost:async()=>true,
    safeStorage:{isEncryptionAvailable:()=>true,encryptString:v=>Buffer.from(String(vault.push(v)-1)),decryptString:b=>vault[+b.toString()]}})
  const read=()=>settings.handle({action:'llmSettingsOpenCode'},()=>true)
  await assert.rejects(read(),/找不到/)
  const provider={first:{options:{apiKey:personal,baseUrl:'https://ignored.example'},model:'wrong'},second:{options:{apiKey:device,baseURL:'https://ignored.example'}}}
  writeFileSync(file,JSON.stringify({provider}))
  await assert.rejects(read(),/baseURL/)
  provider.first.options.baseURL='https://first.example/v1'
  writeFileSync(file,JSON.stringify({provider}))
  const staged=await read()
  noSecrets(JSON.stringify(staged))
  assert.equal(staged.model,'DeepSeek-V4.1-Flash')
  assert.equal(staged.baseUrl,'https://first.example/v1')
  assert.equal(settings.environment().WF_LLM_API_KEY,undefined)
  const save={...staged,action:'llmSettingsSave'}
  await assert.rejects(settings.handle({...save,baseUrl:'https://other.example'},()=>true),/重新读取/)
  const saved=await settings.handle(save,()=>true)
  assert.ok(saved.hasKey)
  assert.equal(settings.environment().WF_LLM_API_KEY,personal)
  noSecrets(readFileSync(join(home,'site','user','ai-settings.json'),'utf8'))
  await assert.rejects(settings.handle(save,()=>true),/重新读取/)
})
