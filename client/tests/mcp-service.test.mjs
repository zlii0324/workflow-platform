import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {createMcp} from '../mcp-service.cjs'
import {examples} from '../prompts.cjs'

function fixture(t,publish=()=>{}){
  const home=mkdtempSync(path.join(tmpdir(),'wf-mcp-profile-'))
  const file=path.join(home,'opencode','connection.json')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  function service(){
    return createMcp({data:home,home,root:home,python:'python',refresh(){},publish})
  }
  return {file,service}
}

test('首次启动自动配置 V1，停用选择跨启动保留，启用后恢复固定命令',async t=>{
  const {file,service}=fixture(t)
  const first=service(),second=service()
  try{
    await first.start()
    const {data}=await first.request({action:'mcpStatus'})
    assert.ok(data.enabled&&data.configured)
    assert.equal(data.v1.mcp.workflowstudio.command.at(-1),file)
    const original=readFileSync(file,'utf8')
    await first.request({action:'mcpDisable'})
    assert.equal(existsSync(file),false)
    assert.equal(existsSync(path.join(path.dirname(file),'tools.json')),false)
    first.close()
    await second.start()
    assert.equal((await second.request({action:'mcpStatus'})).data.enabled,false)
    const next=await second.request({action:'mcpEnable'})
    assert.deepEqual(next.data.v1,data.v1)
    assert.ok(readFileSync(file,'utf8')!==original)
    second.close()
    assert.equal(existsSync(file),false)
    assert.ok(existsSync(path.join(path.dirname(file),'tools.json')))
  }finally{first.close();second.close()}
})

test('切换账号保留 MCP 连接并取消未决审批，原请求不会写入新账号', {timeout:6000},async t=>{
  const review=Promise.withResolvers()
  const {file,service}=fixture(t,value=>{if(value)review.resolve(value)})
  const mcp=service()
  let id=0,writes=0
  try{
    await mcp.start()
    const {token,port}=JSON.parse(readFileSync(file))
    const headers={'Content-Type':'application/json',Authorization:'Bearer '+token}
    async function rpc(method,params){
      const response=await fetch('http://127.0.0.1:'+port+'/mcp',{
        method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:++id,method,params})
      })
      assert.equal(response.status,200)
      if(method==='initialize')headers['Mcp-Session-Id']=response.headers.get('Mcp-Session-Id')
      return (await response.json()).result
    }
    const action=(name,args={})=>rpc('tools/call',{name,arguments:args})
    const access=name=>async req=>{
      if(req.action==='list')return {ok:true,data:[{name,status:'ready',kind:'step',uuid:'id',version:'1.0.0'}]}
      if(req.action==='save')writes++
      return {ok:true,data:{}}
    }
    await rpc('initialize',{protocolVersion:'2025-11-25'})
    assert.equal((await action('list_resources')).structuredContent.code,'AUTH_REQUIRED')
    mcp.bind(access('alice'))
    assert.equal((await action('list_resources')).structuredContent.items[0].name,'alice')
    const pending=action('create_step',examples.step)
    const prev=await review.promise
    mcp.bind(null)
    mcp.bind(access('bob'))
    assert.equal((await mcp.request({action:'mcpDecision',id:prev.id,approved:true})).ok,false)
    assert.equal((await pending).isError,true)
    assert.equal(writes,0)
    assert.equal((await action('list_resources')).structuredContent.items[0].name,'bob')
  }finally{mcp.close()}
})
