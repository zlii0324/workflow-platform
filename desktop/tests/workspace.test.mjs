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

test('失效会话、错误身份和断网均阻止本地操作，断网仍可退出',async()=>{
  for(const change of [{status:401},{status:403},{user:bob},{offline:true}]) {
    const {request,sent,state}=setup()
    await request(login)
    Object.assign(state,change)
    assert.equal((await request({action:'seed'})).code,change.offline?'UNAVAILABLE':'AUTH_REQUIRED')
    if(change.offline) await request({action:'logout'})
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
