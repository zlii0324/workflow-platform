import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {createWorkspace} from '../workspace.cjs'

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
