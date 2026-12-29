import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, mkdtempSync, writeFileSync, rmSync, statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,dirname} from 'node:path'
import {parseEnv} from 'node:util'
import {describe,validate,outputPath,writeSettings,llmTimeoutSeconds,DEFAULT_LLM_TIMEOUT_SECONDS} from '../local-settings.cjs'
import {createReader} from '../reader.cjs'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'

function temporary(t){
  const dir=mkdtempSync(join(tmpdir(),'workflow-device-'))
  t.after(()=>rmSync(dir,{force:true,recursive:true}))
  return dir
}
test('设备配置更新保留注释和其余键，拒绝越权、明文远程登录、密钥及配置行注入',t=>{
  const dir=temporary(t),file=join(dir,'settings.env')
  const old='# 设备\r\nWF_URL=\r\nWF_LLM_API_KEY=secret\r\n'
  writeFileSync(file,old)
  const current=parseEnv(old)
  assert.deepEqual(Object.keys(describe(current,false,{}).values),['WF_URL','WF_PUBLIC_KEY'])
  assert.equal(describe(current,true,{}).values.WF_LLM_API_KEY,undefined)
  assert.throws(()=>validate({WF_PIP_INDEX_URL:'https://mirror.local/simple'},current,false))
  for(const patch of [{WF_URL:'http://remote.example'},{WF_URL:'https://example.com\nWF_PYTHON=bad'},
      {WF_ADMIN_PASSWORD:'unsafe'},{WF_PUBLIC_KEY:'bad'},{WF_PIP_INDEX_URL:'http://name:key@localhost'},
      {WF_DEPENDENCY_TIMEOUT:'0'},{WF_OUTPUT_DIR:'./relative'}])assert.throws(()=>validate(patch,current,true))
  const changes=validate({WF_URL:'https://login.example',WF_PUBLIC_KEY:'AA'.repeat(32),WF_PIP_INDEX_URL:'https://mirror.local/simple',WF_OUTPUT_DIR:join(dir,'my # outputs')},current,true)
  writeSettings(file,changes,current)
  const next=readFileSync(file,'utf8')
  assert.ok(next.includes('# 设备\r\n'))
  assert.deepEqual(parseEnv(next),{...current,...changes})
  assert.throws(()=>writeSettings(file,{WF_URL:''},current),/修改/)
  assert.equal(readFileSync(file,'utf8'),next)
})
test('脚本输出默认位于当前工作区，文件名不重复，可选择其他目录',t=>{
  const dir=temporary(t)
  const first=outputPath(dir,'',['xlsx'])
  assert.equal(dirname(first),join(dir,'outputs'))
  assert.match(first,/\.xlsx$/)
  assert.ok(statSync(dirname(first)).isDirectory())
  assert.notEqual(first,outputPath(dir,'',['xlsx']))
  assert.equal(dirname(outputPath(dir,join(dir,'custom'))),join(dir,'custom'))
})
test('模型生成超时仅管理员可设置，校验秒数边界、环境锁定及清空恢复默认值',t=>{
  const key='WF_LLM_TIMEOUT_SECONDS',previous=process.env[key]
  t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous})
  delete process.env[key]
  const file=join(temporary(t),'device.env')
  assert.equal(DEFAULT_LLM_TIMEOUT_SECONDS,1800)
  for(const raw of [undefined,'','   '])assert.equal(llmTimeoutSeconds(raw),1800)
  assert.equal(describe({},true,{}).defaults[key],'1800')
  assert.equal(describe({},true,{}).values[key],'')
  const guest=describe({[key]:'900'},false,{})
  assert(!Object.hasOwn(guest.values,key)&&!Object.hasOwn(guest.defaults,key))
  assert.throws(()=>validate({[key]:'900'},{},false),/不能修改/)
  for(const raw of ['0','59','3601','-60','60.5','1e3','60s','600\nWF_URL=bad',600,null]){
    assert.throws(()=>validate({[key]:raw},{},true),/WF_LLM_TIMEOUT_SECONDS/)
    assert.throws(()=>llmTimeoutSeconds(raw),/WF_LLM_TIMEOUT_SECONDS/)
  }
  const invalid=describe({[key]:'invalid'},true,{})
  assert.deepEqual(invalid.invalid,[key])
  assert.equal(invalid.values[key],'')
  let current={}
  for(const raw of ['60',' 2700 ','3600','']){
    const patch=validate({[key]:raw},current,true)
    writeSettings(file,patch,current)
    current=parseEnv(readFileSync(file,'utf8'))
    assert.equal(describe(current,true,{}).values[key],raw.trim())
    assert.equal(llmTimeoutSeconds(current[key]),Number(raw)||1800)
  }
  process.env[key]='3000'
  assert(describe({[key]:'3000'},true,{}).locked.includes(key))
  assert.throws(()=>validate({[key]:''},current,true),/不能修改/)
})
test('只读进程按账号隔离，保序，拒绝写入，断线后可以重建',async()=>{
  let count=0
  const reader=createReader(dir=>{
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){}})
    count++
    child.stdin.on('data',line=>{
      const req=JSON.parse(line.toString())
      if(req.uuid==='crash')child.emit('close')
      else if(req.uuid!=='wait')child.stdout.write(JSON.stringify({ok:true,data:[dir,req.uuid]})+'\n')
    })
    return child
  })
  assert.throws(()=>reader.read({action:'save'},'a'))
  const get=(uuid,dir='a')=>reader.read({action:'get',uuid},dir)
  assert.deepEqual((await Promise.all([get('1'),get('2')])).map(r=>r.data),[['a','1'],['a','2']])
  assert.equal(count,1)
  const pending=get('wait')
  assert.deepEqual((await get('3','b')).data,['b','3'])
  assert.equal((await pending).ok,false)
  assert.equal((await get('crash','b')).ok,false)
  assert.ok((await get('4','b')).ok)
  assert.equal(count,3)
  reader.close()
})

test('不会将旧配置中的 URL 凭据、查询参数或无效公钥显示给用户',()=>{
  const data=describe({WF_URL:'https://name:secret@test.local',WF_PIP_INDEX_URL:'https://mirror/?key=secret',WF_PUBLIC_KEY:'secret'},true,{})
  assert.ok(!JSON.stringify(data).includes('secret'))
  assert.deepEqual(data.invalid,['WF_URL','WF_PUBLIC_KEY','WF_PIP_INDEX_URL'])
})
