import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,copyFileSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import path from 'node:path'
import childProcess from 'node:child_process'
import {setTimeout as sleep} from 'node:timers/promises'
import {discoverOpenCode,runOpenCode} from '../opencode-cli.cjs'

function fixture(t,version='opencode v2.7.0'){
  const directory=mkdtempSync(path.join(tmpdir(),'workflow cli 含空格-'))
  t.after(()=>rmSync(directory,{recursive:true,force:true}))
  const executable=path.join(directory,process.platform==='win32'?'opencode.exe':'opencode')
  const script=`#!/usr/bin/env node
const fs=require('node:fs')
const args=process.argv.slice(2)
if(args[0]==='--version'){
  process.stdout.write(${JSON.stringify(version)})
  process.exit(0)
}
const input=fs.readFileSync(0,'utf8')
const keys=Object.keys(process.env).filter(k=>/^(WF_|OPENCODE_|FAKE_API_KEY)/.test(k))
fs.writeFileSync('received.json',JSON.stringify({args,keys,input}))
const send=(type,part)=>console.log(JSON.stringify({type,part}))
const text=(messageID,value)=>send('text',{type:'text',messageID,text:value})
switch(input){
  case 'bad': console.log('not JSON private_value');break
  case 'error': text('x','old');send('error',{message:'private_value'});break
  case 'nonzero':text('x','unsafe');process.exitCode=2;break
  case 'missing':send('tool_use',{output:'private_value'});break
  case 'large':text('x','x'.repeat(65537));break
  case 'overflow':process.stdout.write('x'.repeat(8*1024*1024+1));break
  case 'pending':
    const sub=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'})
    fs.writeFileSync('child.pid',String(sub.pid))
    setInterval(()=>{},1000)
    break
  default:
    console.error('private_value')
    text('first','intermediate')
    send('tool_use',{state:{output:'private_value'}})
    send('step_start',{})
    send('reasoning',{text:'private_value'})
    text('other','not final')
    text('last','已')
    process.stdout.write(JSON.stringify({type:'text',part:{type:'text',messageID:'last',text:'完成'}}))
}
`
  // Windows cannot execute shebang fixtures. Only substitute our temporary
  // fixture executable; retain native process creation and tree cancellation.
  if(process.platform==='win32'){
    writeFileSync(executable,'')
    writeFileSync(executable+'.cjs',script)
    const spawn=childProcess.spawn
    t.mock.method(childProcess,'spawn',(file,args,options)=>file===executable
      ?spawn(process.execPath,[executable+'.cjs',...args],options):spawn(file,args,options))
  }else writeFileSync(executable,script,{mode:0o700})
  return {executable,directory,prompt:'--auto\n--server arbitrary; echo $(test)'}
}

test('只查找本机已安装的 OpenCode，优先使用绝对 PATH，不启动进程',t=>{
  const installed=fixture(t)
  const home=mkdtempSync(path.join(tmpdir(),'workflow cli home-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const bin=path.join(home,'.opencode','bin')
  mkdirSync(bin,{recursive:true})
  const existing=path.join(bin,path.basename(installed.executable))
  copyFileSync(installed.executable,existing)
  const env={HOME:home,USERPROFILE:home,PATH:installed.directory}
  const spawn=t.mock.method(childProcess,'spawn',()=>assert.fail('不应启动程序'))
  assert.equal(discoverOpenCode(env),installed.executable)
  assert.equal(discoverOpenCode({...env,PATH:'.'}),existing)
  assert.equal(spawn.mock.callCount(),0)
})

function setEnv(t,key,value){
  const old=process.env[key]
  t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old})
  process.env[key]=value
}

for(const version of ['1.19.6','opencode v2.7.0']){
  test('OpenCode '+version+' 仅通过 stdin 接收原始任务，隔离环境和过程输出',async t=>{
    const config=fixture(t,version)
    setEnv(t,'WF_LLM_API_KEY','private_value')
    setEnv(t,'FAKE_API_KEY','private_value')
    setEnv(t,'OPENCODE_CONFIG_CONTENT','private_value')
    if(version.startsWith('1')){
      setEnv(t,'PATH',config.directory+path.delimiter+process.env.PATH)
      delete config.executable
    }
    const events=[]
    const result=await runOpenCode({...config,onProgress:event=>events.push(event)})
    const received=JSON.parse(readFileSync(path.join(config.directory,'received.json'),'utf8'))
    const args=['run','--format','json']
    if(version.startsWith('opencode v2'))args.push('--standalone')
    assert.deepEqual(received,{input:config.prompt,args,keys:[]})
    assert.deepEqual(result,{text:'已完成'})
    assert.ok(events.some(event=>event.phase==='tool'))
    assert.ok(events.every(event=>Object.keys(event).join()==='phase'))
  })
}

test('拒绝非绝对路径、脚本启动器、未知版本和无效任务',async t=>{
  const config=fixture(t,'not a cli')
  for(const executable of ['./opencode','opencode --auto','other',path.join(config.directory,'opencode.cmd')])
    await assert.rejects(runOpenCode({...config,executable}),{code:'OPENCODE_EXECUTABLE'})
  await assert.rejects(runOpenCode({...config,directory:'.'}),{code:'OPENCODE_DIRECTORY'})
  for(const prompt of [' ','x'.repeat(32769),'bad\0'])
    await assert.rejects(runOpenCode({...config,prompt}),{code:'OPENCODE_PROMPT'})
  await assert.rejects(runOpenCode(config),{code:'OPENCODE_VERSION'})
  assert.equal(existsSync(path.join(config.directory,'received.json')),false)
})

test('拒绝额外输出、执行错误、超限或缺失结果，不回显原始错误',async t=>{
  const config=fixture(t)
  for(const [prompt,code] of Object.entries({bad:'OPENCODE_OUTPUT',error:'OPENCODE_FAILED',
    nonzero:'OPENCODE_FAILED',missing:'OPENCODE_OUTPUT',large:'OPENCODE_LIMIT',overflow:'OPENCODE_LIMIT'})){
    await assert.rejects(runOpenCode({...config,prompt}),error=>{
      assert.equal(error.code,code,prompt)
      assert.doesNotMatch(error.message,/private_value|unsafe|intermediate/)
      return true
    })
  }
})

test('取消未启动请求及正在运行的 CLI 进程树',async t=>{
  const config=fixture(t),file=path.join(config.directory,'child.pid')
  await assert.rejects(runOpenCode({...config,signal:AbortSignal.abort()}),{code:'CANCELLED'})
  assert.equal(existsSync(path.join(config.directory,'received.json')),false)
  const controller=new AbortController()
  t.after(()=>controller.abort())
  const pending=assert.rejects(runOpenCode({...config,prompt:'pending',signal:controller.signal}),{code:'CANCELLED'})
  for(let i=0;!existsSync(file)&&i<200;i++)await sleep(20)
  const pid=Number(readFileSync(file,'utf8'))
  assert.ok(pid>1)
  const alive=()=>{try{process.kill(pid,0);return true}catch{return false}}
  t.after(()=>{if(alive())process.kill(pid,'SIGKILL')})
  controller.abort()
  await pending
  for(let i=0;alive()&&i<100;i++)await sleep(20)
  assert.equal(alive(),false)
})
