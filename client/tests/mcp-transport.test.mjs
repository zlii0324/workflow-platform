import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {chmodSync,existsSync,mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createInterface} from 'node:readline'
import http from 'node:http'
import {startMcp} from '../mcp-transport.cjs'

const tools=[{name:'sample',description:'读取本机示例',inputSchema:{type:'object'}}]
const relay=fileURLToPath(new URL('../engine/mcp_stdio.py',import.meta.url))
const interpreters=['../../.venv/','../.venv/'].map(folder=>fileURLToPath(
  new URL(folder+(process.platform==='win32'?'Scripts/python.exe':'bin/python'),import.meta.url)))
const python=process.env.WF_TEST_PYTHON||interpreters.find(existsSync)||(process.platform==='win32'?'python':'python3')
const rpc=(id,method,params={})=>({jsonrpc:'2.0',id,method,params})
const init=(protocolVersion='2025-11-25')=>rpc(0,'initialize',{
  clientInfo:{name:'opencode-test',version:'1'},capabilities:{},protocolVersion
})
const tool=(id,args={})=>rpc(id,'tools/call',{name:'sample',arguments:args})
async function fixture(t,call=async()=>({ok:true}),persistent=false){
  const folder=mkdtempSync(join(tmpdir(),'workflow-mcp-'))
  const descriptor=join(folder,'用户 会话',persistent?'connection.json':'session.json')
  const catalog=join(dirname(descriptor),'tools.json'),disabled=join(dirname(descriptor),'disabled')
  const tokens=[]
  t.after(()=>rmSync(folder,{recursive:true,force:true}))
  async function start(){
    const instance=await startMcp({descriptor,tools,call})
    tokens.push(JSON.parse(readFileSync(descriptor)).token)
    t.after(()=>instance.close())
    return instance
  }
  const instance=await start()
  if(persistent)writeFileSync(catalog,JSON.stringify({tools}),{mode:0o600})
  const {port,token}=JSON.parse(readFileSync(descriptor))
  let session
  const post=(message,headers={},method='POST')=>new Promise((resolve,reject)=>{
    const options={host:'127.0.0.1',port,path:'/mcp',method,agent:false,headers:{
      Authorization:'Bearer '+token,'Content-Type':'application/json',
      Accept:'application/json, text/event-stream',...(session?{'Mcp-Session-Id':session}:{}),...headers
    }}
    const request=http.request(options,response=>{
      let body=''
      response.setEncoding('utf8')
      response.on('data',chunk=>body+=chunk)
      response.once('end',()=>{
        if(response.headers['mcp-session-id'])session=response.headers['mcp-session-id']
        resolve({status:response.statusCode,data:body?JSON.parse(body):null})
      })
    })
    request.once('error',reject)
    request.end(typeof message==='string'?message:JSON.stringify(message))
  })
  function connect(){
    const child=spawn(python,['-I','-S','-B','-X','utf8',relay,descriptor],{
      env:{...process.env,HTTP_PROXY:'http://127.0.0.1:1',NO_PROXY:''}
    })
    t.after(()=>child.kill())
    const events=createInterface({input:child.stdout})[Symbol.asyncIterator]()
    let stderr=''
    child.stderr.on('data',chunk=>stderr+=chunk)
    return {
      write(message){child.stdin.write((typeof message==='string'?message:JSON.stringify(message))+'\n')},
      async read(){
        const {value}=await events.next()
        assert.ok(value,'relay closed unexpectedly')
        assert.ok(!tokens.some(secret=>value.includes(secret))&&!value.includes(descriptor))
        return JSON.parse(value)
      },
      async end(){
        const exit=once(child,'close')
        child.stdin.end()
        assert.equal((await exit)[0],0)
        assert.equal(stderr,'')
      }
    }
  }
  return {descriptor,catalog,disabled,start,instance,post,connect}
}

test('仅接受已认证的本机 MCP 请求，会话与协商版本绑定',async t=>{
  const {descriptor,post,instance}=await fixture(t)
  if(process.platform!=='win32')assert.equal(statSync(descriptor).mode&0o077,0)
  assert.equal((await post(init(),{Authorization:'Bearer wrong'})).status,401)
  assert.equal((await post(init(),{Origin:'http://untrusted.invalid'})).status,403)
  assert.equal((await post(init(),{Host:'untrusted.invalid'})).status,403)
  assert.equal((await post(init(),{'Content-Type':'text/plain'})).status,415)
  assert.equal((await post('',{},'GET')).status,405)
  assert.equal((await post('{')).data.error.code,-32700)
  assert.equal((await post(tool(1))).data.error.code,-32002)
  const first=await post(init('2025-06-18'))
  assert.equal(first.data.result.protocolVersion,'2025-06-18')
  assert.ok(first.data.result.capabilities.tools)
  assert.equal((await post(rpc(1,'ping'),{'Mcp-Session-Id':'bad'})).status,404)
  assert.equal((await post(rpc(2,'ping'),{'Mcp-Protocol-Version':'2025-11-25'})).status,400)
  assert.equal((await post(rpc(undefined,'notifications/initialized'))).status,202)
  assert.equal((await post(rpc(3,'other'))).data.error.code,-32601)
  assert.equal((await post(rpc(4,'tools/call',{name:'private'}))).data.error.code,-32602)
  assert.equal((await post(tool(5,[]))).data.error.code,-32602)
  assert.equal((await post(' ',{'Content-Length':4*1024*1024+1})).status,413)
  assert.equal((await post('',{},'DELETE')).status,204)
  assert.equal((await post(tool(6))).status,404)
  instance.close()
  assert.equal(existsSync(descriptor),false)
})

test('断开标准输入撤销本连接等待中的调用，不影响其他会话', {timeout:12000}, async t=>{
  const started=Promise.withResolvers()
  const {connect}=await fixture(t,async(_,args,signal)=>{
    if(!args.wait)return {ok:true}
    started.resolve(signal)
    return new Promise(()=>{})
  })
  const first=connect()
  first.write(init())
  await first.read()
  first.write(rpc(undefined,'notifications/initialized'))
  first.write(tool(2,{wait:true}))
  const signal=await started.promise
  await first.end()
  assert.ok(signal.aborted)
  const second=connect()
  second.write(init())
  await second.read()
  second.write(rpc(undefined,'notifications/initialized'))
  second.write(tool(2))
  assert.deepEqual((await second.read()).result.structuredContent,{ok:true})
  await second.end()
})

test('Python stdio 真实握手、工具清单、中文参数与错误结构', {timeout:12000}, async t=>{
  const {connect}=await fixture(t,async(name,args)=>{
    if(args.fail)throw Object.assign(Error('已拒绝运行'),{code:'REJECTED'})
    return {name,args}
  })
  const child=connect()
  child.write(init('2030-01-01'))
  assert.equal((await child.read()).result.protocolVersion,'2025-11-25')
  child.write(rpc(undefined,'notifications/initialized'))
  child.write(rpc(1,'tools/list'))
  assert.deepEqual((await child.read()).result.tools,tools)
  child.write(tool(2,{text:'标题\n中文'}))
  const {result}=await child.read()
  assert.deepEqual(result.structuredContent,{name:'sample',args:{text:'标题\n中文'}})
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent)
  assert.equal(result.isError,false)
  child.write(tool(3,{fail:true}))
  const error=await child.read()
  assert.equal(error.result.isError,true)
  assert.equal(error.result.structuredContent.code,'REJECTED')
  await child.end()
})

test('相同编号跨连接隔离，取消和退出能中断等待中的工具', {timeout:12000}, async t=>{
  const signals=new Map(),second=Promise.withResolvers()
  const {connect,instance}=await fixture(t,async(_,args,signal)=>{
    signals.set(args.peer,signal)
    if(signals.size===2)second.resolve()
    return new Promise(()=>{})
  })
  const clients=[connect(),connect()]
  for(const [i,c] of clients.entries()){
    c.write(init('2024-11-05'))
    assert.equal((await c.read()).result.protocolVersion,'2024-11-05')
    c.write(rpc(undefined,'notifications/initialized'))
    c.write(tool(7,{peer:i}))
  }
  await second.promise
  clients[0].write(rpc(undefined,'notifications/cancelled',{requestId:7}))
  assert.equal((await clients[0].read()).result.structuredContent.code,'CANCELLED')
  assert.equal(signals.get(0).aborted,true)
  assert.equal(signals.get(1).aborted,false)
  clients[1].write(rpc(8,'ping'))
  assert.deepEqual((await clients[1].read()).result,{})
  instance.close()
  assert.equal(signals.get(1).aborted,true)
})

test('旧连接无法跨越重新授权，旧服务关闭时保留新会话文件', {timeout:12000}, async t=>{
  let calls=0
  const {connect,instance,start,descriptor}=await fixture(t,async()=>({calls:++calls}))
  const old=connect()
  old.write(init())
  await old.read()
  const next=await start()
  instance.close()
  assert.ok(existsSync(descriptor))
  old.write(tool(1))
  assert.equal((await old.read()).error.code,-32001)
  assert.equal(calls,0)
  const current=connect()
  current.write(init('2025-03-26'))
  assert.equal((await current.read()).result.protocolVersion,'2025-03-26')
  current.write(rpc(undefined,'notifications/initialized'))
  current.write(tool(2))
  assert.equal((await current.read()).result.structuredContent.calls,1)
  await current.end()
  await old.end()
  next.close()
  assert.equal(existsSync(descriptor),false)
})

test('固定配置在桌面未启动时提供工具清单，后续请求按需接入，不重放离线调用', {timeout:12000}, async t=>{
  const calls=[]
  const {connect,instance,start,descriptor}=await fixture(t,async(_,args)=>{
    calls.push(args)
    return args
  },true)
  instance.close()
  assert.equal(existsSync(descriptor),false)
  const child=connect()
  child.write(rpc(1,'tools/list'))
  assert.equal((await child.read()).error.code,-32002)
  child.write(init('2030-01-01'))
  const handshake=await child.read()
  assert.equal(handshake.result.protocolVersion,'2025-11-25')
  assert.deepEqual(handshake.result.capabilities,{tools:{listChanged:false}})
  child.write(rpc(undefined,'notifications/initialized'))
  child.write(rpc(2,'tools/list'))
  assert.deepEqual((await child.read()).result,{tools})
  child.write(rpc(3,'ping'))
  assert.deepEqual((await child.read()).result,{})
  child.write(tool(4,{text:'不会重发'}))
  const unavailable=(await child.read()).result
  assert.equal(unavailable.isError,true)
  assert.equal(unavailable.structuredContent.code,'DESKTOP_UNAVAILABLE')
  assert.match(unavailable.content[0].text,/打开工作流平台桌面端并登录/)
  const next=await start()
  child.write(tool(5,{text:'启动后'}))
  assert.deepEqual((await child.read()).result.structuredContent,{text:'启动后'})
  next.close()
  child.write(rpc(6,'tools/list'))
  assert.deepEqual((await child.read()).result,{tools})
  await start()
  child.write(tool(7,{text:'重启后'}))
  assert.deepEqual((await child.read()).result.structuredContent,{text:'重启后'})
  assert.deepEqual(calls,[{text:'启动后'},{text:'重启后'}])
  await child.end()
})

test('更换本机地址后，旧调用和取消不跨桌面进程，仍可并发和断开', {timeout:12000}, async t=>{
  const calls=[],signals=new Map()
  const old=Promise.withResolvers(),current=Promise.withResolvers(),last=Promise.withResolvers()
  const {connect,instance,start}=await fixture(t,async(_,args,signal)=>{
    calls.push(args.name)
    signals.set(args.name,signal)
    if(args.name==='old')old.resolve()
    if(args.name==='current')current.resolve()
    if(args.name==='last')last.resolve()
    return new Promise(()=>{})
  },true)
  const child=connect()
  child.write(init('2024-11-05'))
  assert.equal((await child.read()).result.protocolVersion,'2024-11-05')
  child.write(rpc(undefined,'notifications/initialized'))
  child.write(tool(1,{name:'old'}))
  await old.promise
  const cancellations=[]
  const create=http.createServer
  t.mock.method(http,'createServer',(...args)=>{
    const server=create(...args)
    server.on('request',req=>{
      let raw=''
      req.on('data',chunk=>raw+=chunk)
      req.on('end',()=>{
        if(raw&&JSON.parse(raw).method==='notifications/cancelled')cancellations.push(JSON.parse(raw).params.requestId)
      })
    })
    return server
  })
  await start()
  child.write(tool(2,{name:'current'}))
  await current.promise
  child.write(rpc(undefined,'notifications/cancelled',{requestId:1}))
  child.write(rpc(3,'ping'))
  assert.deepEqual((await child.read()).result,{})
  assert.deepEqual(cancellations,[])
  assert.equal(signals.get('current').aborted,false)
  instance.close()
  const interrupted=await child.read()
  assert.equal(interrupted.id,1)
  assert.equal(interrupted.error.code,-32001)
  child.write(rpc(undefined,'notifications/cancelled',{requestId:2}))
  assert.equal((await child.read()).result.structuredContent.code,'CANCELLED')
  assert.deepEqual(cancellations,[2])
  assert.equal(signals.get('current').aborted,true)
  child.write(tool(4,{name:'last'}))
  await last.promise
  await child.end()
  assert.equal(signals.get('last').aborted,true)
  assert.deepEqual(calls,['old','current','last'])
})

test('固定配置拒绝无效凭据、公开连接文件和停用标记，不泄露端口令牌', {timeout:12000}, async t=>{
  let calls=0
  const {descriptor,catalog,disabled,connect}=await fixture(t,async()=>({calls:++calls}),true)
  const child=connect()
  child.write(init())
  await child.read()
  const credentials=readFileSync(descriptor)
  writeFileSync(descriptor,JSON.stringify({port:1234,token:'bad'}))
  child.write(tool(1))
  assert.equal((await child.read()).result.structuredContent.code,'DESKTOP_UNAVAILABLE')
  writeFileSync(descriptor,credentials)
  if(process.platform!=='win32'){
    chmodSync(descriptor,0o644)
    child.write(tool(2))
    assert.equal((await child.read()).result.structuredContent.code,'DESKTOP_UNAVAILABLE')
    chmodSync(descriptor,0o600)
    chmodSync(catalog,0o644)
    child.write(rpc(3,'tools/list'))
    assert.equal((await child.read()).error.code,-32001)
    chmodSync(catalog,0o600)
  }
  child.write(tool(4))
  assert.equal((await child.read()).result.structuredContent.calls,1)
  writeFileSync(disabled,'',{mode:0o600})
  child.write(tool(5))
  assert.match((await child.read()).error.message,/停用/)
  rmSync(catalog)
  rmSync(descriptor)
  child.write(rpc(6,'tools/list'))
  assert.match((await child.read()).error.message,/停用/)
  assert.equal(calls,1)
  await child.end()
})

test('首次按需握手后可立即取消工具调用，随后仍能正常请求', {timeout:12000}, async t=>{
  const {connect}=await fixture(t,async(_,args)=>args.wait?new Promise(()=>{}):{ok:true},true)
  const child=connect()
  child.write(init())
  await child.read()
  child.write(tool('early',{wait:true}))
  child.write(rpc(undefined,'notifications/cancelled',{requestId:'early'}))
  assert.equal((await child.read()).result.structuredContent.code,'CANCELLED')
  child.write(tool('later'))
  assert.deepEqual((await child.read()).result.structuredContent,{ok:true})
  await child.end()
})
