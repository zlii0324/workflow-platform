import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readdirSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createWorkspace} from '../workspace.cjs'

const alice='08e82bec-6167-4c85-9e4a-308ae30d0738',bob='f800546d-aa2b-46b2-8fb6-65342d90c560'
const history={threads:[{text:'私有内容',reply:'测试回复'}]}
const load={action:'chatLoad'},clear={action:'chatClear'},save={action:'chatSave',history}
const saved={ok:true,data:true}
const loaded={ok:true,data:{available:true,enabled:true,history}}

function setup(t){
  const home=mkdtempSync(join(tmpdir(),'workflow-chat-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const state={available:true,backend:'gnome_libsecret'},network=[],vault=[]
  const files=()=>readdirSync(home,{recursive:true}).map(p=>join(home,p)).filter(p=>statSync(p).isFile())
  const safeStorage={
    isEncryptionAvailable:()=>state.available,
    getSelectedStorageBackend:()=>state.backend,
    encryptString(plain){
      if(state.error)throw Error('私有内容')
      return Buffer.from(String(vault.push(plain)-1))
    },
    decryptString(buffer){
      if(state.error)throw Error('私有内容')
      return vault[Number(buffer.toString())]
    }
  }
  async function login(uuid=alice,url='http://127.0.0.1:8012'){
    let external
    const {request}=createWorkspace({url,home,safeStorage,
      mcp:{bind(access){external=access}},
      async fetchImpl(endpoint,req){
        network.push([endpoint,req.body])
        const user={uuid,login:'user',is_active:true}
        return Response.json({user,token:'access',refresh_token:'refresh'})
      },
      send(){assert.fail('不得访问运行引擎')}
    })
    for(const req of [load,save,clear])assert.equal((await request(req)).code,'AUTH_REQUIRED')
    assert.ok((await request({action:'login',login:'user',password:'test'})).ok)
    return {request,external}
  }
  return {state,login,network,files,vault}
}

test('本机对话由用户开启，加密原子替换，不向网络、运行引擎或 MCP 发送',async t=>{
  const {login,network,files,vault}=setup(t)
  const {request,external}=await login()
  assert.deepEqual(await request(load),{ok:true,data:{available:true,enabled:false}})
  assert.deepEqual(files(),[])
  for(const req of [load,save,clear]){
    assert.equal((await external(req,new AbortController().signal)).code,'AUTH_REQUIRED')
    assert.equal((await request({...req,dir:'other'})).ok,false)
  }
  assert.equal(vault.length,0)
  assert.deepEqual(await request({...save,history:{draft:'旧草稿'}}),saved)
  assert.deepEqual(await request(save),saved)
  assert.deepEqual(await request(load),loaded)
  assert.equal(network.length,1)
  const [file]=files()
  assert.equal(files().length,1)
  assert.doesNotMatch(readFileSync(file,'utf8'),/私有内容|旧草稿|测试回复/)
  if(process.platform!=='win32')assert.equal(statSync(file).mode&0o777,0o600)
  await request({action:'logout'})
  for(const req of [load,save,clear])assert.equal((await request(req)).code,'AUTH_REQUIRED')
  const restored=await login()
  assert.deepEqual(await restored.request(load),loaded)
  assert.deepEqual(await restored.request(clear),saved)
  assert.deepEqual(await restored.request(clear),saved)
  assert.deepEqual(files(),[])
  assert.doesNotMatch(JSON.stringify(network),/私有内容|旧草稿|测试回复/)
})

test('对话记录按服务和账号隔离，复制文件后拒绝加载或静默覆盖，仍可主动清除',async t=>{
  const {login,files}=setup(t)
  const user=await login()
  await user.request(save)
  const [first]=files(),original=readFileSync(first)
  for(const other of [await login(bob),await login(alice,'http://127.0.0.1:8001')]){
    assert.equal((await other.request(load)).data.enabled,false)
    assert.deepEqual(await other.request({...save,history:{draft:'另一记录'}}),saved)
    const file=files().find(f=>f!==first)
    writeFileSync(file,original)
    assert.equal((await other.request(load)).ok,false)
    assert.equal((await other.request(save)).ok,false)
    assert.deepEqual(await other.request(clear),saved)
    assert.deepEqual(await user.request(load),loaded)
  }
})

test('加密不可用、文件损坏、密钥失败时不回退为明文，不泄露错误细节或旧记录',async t=>{
  const {state,login,files,vault}=setup(t)
  const {request}=await login()
  state.available=false
  assert.deepEqual((await request(load)).data,{available:false,enabled:false})
  assert.equal((await request(save)).ok,false)
  state.available=true
  if(process.platform==='linux'){
    state.backend='basic_text'
    assert.equal((await request(save)).ok,false)
    state.backend='kwallet6'
  }
  assert.equal(vault.length,0)
  assert.deepEqual(files(),[])
  await request(save)
  const [file]=files()
  const bytes=readFileSync(file)
  state.error=true
  for(const req of [save,load]){
    const result=await request(req)
    assert.equal(result.ok,false)
    assert.doesNotMatch(result.error,/私有内容|测试回复/)
    assert.deepEqual(readFileSync(file),bytes)
  }
  state.error=false
  assert.deepEqual(await request(load),loaded)
  writeFileSync(file,'损坏的文件')
  assert.equal((await request(load)).ok,false)
  state.available=false
  assert.deepEqual((await request(load)).data,{available:false,enabled:true})
  assert.deepEqual(await request(clear),saved)
  assert.deepEqual(files(),[])
})

test('仅保存 4 MiB 以内的 JSON 对象，按 UTF-8 字节计数',async t=>{
  const {login,vault}=setup(t),{request}=await login()
  const remaining=4*1024*1024-Buffer.byteLength(JSON.stringify({draft:''}))
  const boundary={draft:'a'.repeat(remaining-3)+'字'}
  assert.deepEqual(await request({...save,history:boundary}),saved)
  const cyclic={}
  cyclic.self=cyclic
  for(const bad of [null,undefined,[],cyclic,'test',false,{draft:boundary.draft+'b'}]){
    assert.equal((await request({...save,history:bad})).ok,false)
  }
  assert.equal(vault.length,1)
  assert.deepEqual((await request(load)).data.history,boundary)
})

test('访问过期后暂停本地历史的读写和清除，不通过历史操作触发网络续期',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']})
  const {login,network,files}=setup(t),{request}=await login()
  await request(save)
  t.mock.timers.setTime(61*60*1000)
  for(const req of [load,save,clear])assert.equal((await request(req)).code,'UNAVAILABLE')
  assert.equal(network.length,1)
  assert.equal(files().length,1)
})
