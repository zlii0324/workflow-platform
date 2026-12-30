import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {registerV1} from '../opencode-config.cjs'

const entry={type:'local',enabled:true,timeout:3600000,
  command:['python3.13','-I','-S','-B','-X','utf8','/新 目录/client/engine/mcp_stdio.py','/应用/connection.json']}
const secret='private-test-key'
function setup(t,contents){
  const home=fs.mkdtempSync(join(tmpdir(),'workflow-config-'))
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}))
  const dir=join(home,'.config','opencode'),file=join(dir,'opencode.json')
  if(contents!==undefined){
    fs.mkdirSync(dir,{recursive:true})
    fs.writeFileSync(file,contents)
  }
  return {home,dir,file,read:()=>JSON.parse(fs.readFileSync(file,'utf8'))}
}
function rejected(result){
  assert.equal(result.configured,false)
  assert.match(result.message,/[\u4e00-\u9fff]/)
  assert(!JSON.stringify(result).includes(secret))
}

test('空目录写入 V1 本机命令，不写入无关属性，重复启动不重写',t=>{
  const {home,file,read}=setup(t)
  assert.deepEqual(registerV1({...entry,token:secret},home),{configured:true})
  assert.deepEqual(read(),{mcp:{workflowstudio:entry}})
  if(process.platform!=='win32')assert.equal(fs.statSync(file).mode&0o077,0)
  t.mock.method(fs,'writeFileSync',()=>assert.fail('不应改写相同配置'))
  assert.deepEqual(registerV1(entry,home),{configured:true})
})

test('保留模型、权限、其他服务和非安全整数，结果不含任何凭据',t=>{
  const config={provider:{company:{options:{apiKey:secret,baseURL:'https://gateway/path:a'}}},
    model:'company/model',permission:{bash:'ask'},mcp:{another:{type:'local',command:['tool','"key":']}}}
  const source='\uFEFF'+JSON.stringify(config).replace(/^{/,'{"id":9007199254740993,')
  const {home,file,read}=setup(t,source)
  assert.deepEqual(registerV1(entry,home),{configured:true})
  assert.match(fs.readFileSync(file,'utf8'),/"id": 9007199254740993/)
  const {id,...actual}=read()
  assert.deepEqual(actual,{...config,mcp:{...config.mcp,workflowstudio:entry}})
})

test('升级旧平台命令并保留已有环境和超时设置',t=>{
  const old={...entry,timeout:20000,environment:{CUSTOM:secret},
    command:['C:\\app\\python.exe','-I','-S','-B','-X','utf8','C:\\app\\client\\engine\\mcp_stdio.py','C:\\app\\opencode\\old\\session.json']}
  const {home,read}=setup(t,JSON.stringify({mcp:{workflowstudio:old}}))
  assert.deepEqual(registerV1(entry,home),{configured:true})
  assert.deepEqual(read().mcp.workflowstudio,{...old,command:entry.command})
})

test('手动关闭、同名自定义服务、V2、无效编码和有歧义的 JSON 均原样保留',t=>{
  const {home,file}=setup(t,'')
  const configs=[
    ...[false,null,{...entry,enabled:false},{type:'remote',url:secret},
      {type:'local',command:['other','mcp_stdio.py','session.json']}].map(workflowstudio=>({mcp:{workflowstudio}})),
    {mcp:{servers:{}}},{version:2},{mcp:[]},{mcp:null},{mcp:false}
  ]
  for(const source of [...configs.map(config=>JSON.stringify({...config,apiKey:secret})),
    '[]','null','', '{"mcp":1.0}', '{"mcp":{},"m\\u0063p":{}}','{"apiKey":"'+secret+'",}',
    '{"key":1,"key":2}',Buffer.from([123,34,120,34,58,34,255,34,125]),' '.repeat(2*1024*1024)+'{}']){
    fs.writeFileSync(file,source)
    rejected(registerV1(entry,home))
    assert.deepEqual(fs.readFileSync(file),Buffer.from(source))
  }
})

test('存在 JSONC 时不创建冲突配置，也不覆盖原文件',t=>{
  const {home,file}=setup(t,'{}')
  fs.writeFileSync(file+'c','// '+secret)
  rejected(registerV1(entry,home))
  assert.equal(fs.readFileSync(file,'utf8'),'{}')
  fs.unlinkSync(file)
  rejected(registerV1(entry,home))
  assert(!fs.existsSync(file))
  assert.equal(fs.readFileSync(file+'c','utf8'),'// '+secret)
})

test('保留并发修改，写入失败后临时文件不会残留',t=>{
  const {home,dir,file}=setup(t,'{}')
  const write=fs.writeFileSync
  const changed=JSON.stringify({model:'modified',apiKey:secret})
  t.mock.method(fs,'writeFileSync',(...args)=>{
    write(...args)
    if(args[0].endsWith('.tmp'))write(file,changed)
  })
  rejected(registerV1(entry,home))
  assert.equal(fs.readFileSync(file,'utf8'),changed)
  t.mock.method(fs,'renameSync',()=>{throw Error(secret)})
  rejected(registerV1(entry,home))
  assert.equal(fs.readFileSync(file,'utf8'),changed)
  assert.deepEqual(fs.readdirSync(dir),['opencode.json'])
})

test('不覆盖配置链接及其目标',{skip:process.platform==='win32'},t=>{
  const {home,dir,file}=setup(t,'{}')
  const target=join(dir,'original.json')
  fs.renameSync(file,target)
  fs.symlinkSync(target,file)
  rejected(registerV1(entry,home))
  assert(fs.lstatSync(file).isSymbolicLink())
  assert.equal(fs.readFileSync(target,'utf8'),'{}')
})
