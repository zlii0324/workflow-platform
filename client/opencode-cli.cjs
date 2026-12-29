// OpenCode owns model selection, credentials and tool permissions. This adapter
// never uses a command shell, appends model-supplied flags or resumes a session.
const childProcess=require('node:child_process')
const {accessSync,constants,statSync}=require('node:fs')
const path=require('node:path')
const {StringDecoder}=require('node:string_decoder')
const {stripVTControlCharacters}=require('node:util')

const windows=process.platform==='win32'
const maxStream=8*1024*1024,maxText=64*1024
const errors={
  OPENCODE_EXECUTABLE:'找不到 OpenCode CLI。请选择可信的 OpenCode 可执行文件。Windows 请直接选择 opencode.exe，不支持 .cmd 或 .bat。',
  OPENCODE_DIRECTORY:'请重新选择可访问的本机工作目录。',
  OPENCODE_PROMPT:'请填写任务描述，最多 32 KB。',
  OPENCODE_VERSION:'无法确认 OpenCode CLI 版本。请检查所选程序是否支持 OpenCode 1.x 或 2.x。',
  OPENCODE_FAILED:'OpenCode 执行失败。请在客户端检查模型配置、工具权限及任务记录，避免重复执行。',
  OPENCODE_OUTPUT:'未收到 OpenCode 的有效最终回复。请先检查任务记录，避免重复执行。',
  OPENCODE_LIMIT:'OpenCode 返回内容超出限制，已停止接收。请在 OpenCode 中查看任务记录。',
  OPENCODE_TIMEOUT:'等待 OpenCode 超时，已请求停止。已完成的操作不会回滚。',
  CANCELLED:'已请求停止 OpenCode，已完成的操作不会回滚。'
}
function failure(code){return Object.assign(new Error(errors[code]),{code})}

// Keep OS lookup and user configuration directories, never inherit platform
// credentials, provider keys, injected runtimes or permission overrides.
const osVars=new Set(['PATH','SYSTEMROOT','WINDIR','USERPROFILE','HOME','LOCALAPPDATA','APPDATA',
  'TEMP','TMPDIR','TMP','LANG','LC_ALL','TZ','XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_CACHE_HOME',
  'XDG_STATE_HOME','XDG_RUNTIME_DIR','DISPLAY','WAYLAND_DISPLAY','DBUS_SESSION_BUS_ADDRESS',
  'SSL_CERT_FILE','SSL_CERT_DIR','NODE_EXTRA_CA_CERTS','PROGRAMFILES','PROGRAMFILES(X86)','COMSPEC'])
function environment(){
  const env={NO_COLOR:'1'}
  for(const [key,value] of Object.entries(process.env)){
    if(osVars.has(key.toUpperCase()))env[windows?key.toUpperCase():key]=value
  }
  env.PATH=(env.PATH||'').split(path.delimiter).filter(p=>path.isAbsolute(p)).join(path.delimiter)
  return env
}

function resolveCli(executable,env){
  if(typeof executable!=='string'||!executable||executable.includes('\0'))throw failure('OPENCODE_EXECUTABLE')
  let choices
  if(executable==='opencode'){
    // Resolve before launch so Windows never implicitly searches the selected project.
    const dirs=(env.PATH||'').split(path.delimiter).filter(dir=>path.isAbsolute(dir))
    const home=windows?env.USERPROFILE:env.HOME
    if(home&&path.isAbsolute(home))dirs.push(path.join(home,'.opencode','bin'))
    if(!windows)dirs.push('/opt/homebrew/bin','/usr/local/bin')
    choices=dirs.map(dir=>path.join(dir,windows?'opencode.exe':'opencode'))
  }else{
    if(!path.isAbsolute(executable)||/\.(bat|cmd)$/i.test(executable)||
       (windows&&!/\.exe$/i.test(executable)))throw failure('OPENCODE_EXECUTABLE')
    choices=[executable]
  }
  for(const file of choices){
    try{
      if(!statSync(file).isFile())continue
      accessSync(file,constants.X_OK)
      return file
    }catch{}
  }
  throw failure('OPENCODE_EXECUTABLE')
}

// Discovery only checks the file. Even --version must wait for approval.
function discoverOpenCode(env=environment()){
  try{return resolveCli('opencode',env)}
  catch{return ''}
}

function terminateTree(child){
  if(!child.pid)return
  const fallback=()=>{try{child.kill('SIGKILL')}catch{}}
  if(!windows){
    try{process.kill(-child.pid,'SIGKILL')}catch{fallback()}
    return
  }
  // Use an absolute path to avoid looking up taskkill in the selected project.
  try{
    const tool=path.join(process.env.SystemRoot||'C:\\Windows','System32','taskkill.exe')
    const killer=childProcess.spawn(tool,['/PID',String(child.pid),'/T','/F'],{
      windowsHide:true,shell:false,stdio:'ignore',env:environment(),timeout:5000
    })
    killer.once('error',fallback)
    killer.once('close',code=>{if(code!==0)fallback()})
  }catch{fallback()}
}

function invoke(file,args,{cwd,env,signal,input,timeout,limit,line}){
  return new Promise((resolve,reject)=>{
    const probe=input===undefined
    if(signal?.aborted)return reject(failure('CANCELLED'))
    let child
    try{
      child=childProcess.spawn(file,args,{cwd,env,windowsHide:true,shell:false,
        detached:!windows,stdio:['pipe','pipe','ignore']})
    }catch{return reject(failure('OPENCODE_EXECUTABLE'))}
    const decoder=new StringDecoder('utf8')
    let received=0,tail='',stopped
    const cancel=()=>stop('CANCELLED')
    const timer=setTimeout(()=>stop('OPENCODE_TIMEOUT'),timeout)
    function stop(code){
      if(stopped)return
      stopped=code
      terminateTree(child)
    }
    signal?.addEventListener('abort',cancel,{once:true})
    child.on('error',()=>stop('OPENCODE_EXECUTABLE'))
    child.stdin.on('error',()=>stop('OPENCODE_FAILED'))
    child.stdout.on('error',()=>stop('OPENCODE_OUTPUT'))
    child.stdout.on('data',chunk=>{
      if(stopped)return
      received+=chunk.length
      if(received>limit)return stop('OPENCODE_LIMIT')
      const lines=(tail+decoder.write(chunk)).split('\n')
      tail=lines.pop()
      for(const value of lines){
        if(stopped)break
        const error=line(value)
        if(error)stop(error)
      }
    })
    child.once('close',code=>{
      clearTimeout(timer)
      signal?.removeEventListener('abort',cancel)
      if(!stopped&&code!==0)stopped=probe?'OPENCODE_VERSION':'OPENCODE_FAILED'
      if(!stopped)stopped=line(tail+decoder.end())
      if(stopped)reject(failure(stopped))
      else resolve()
    })
    // Both CLI versions read the full task from stdin when no message argument
    // is present. It cannot be mistaken for --auto, or appear on a process list.
    child.stdin.end(input)
  })
}

async function runOpenCode({executable='opencode',directory,prompt,signal,onProgress}){
  if(signal?.aborted)throw failure('CANCELLED')
  if(typeof prompt!=='string'||!prompt.trim()||prompt.includes('\0')||Buffer.byteLength(prompt)>32768)
    throw failure('OPENCODE_PROMPT')
  try{
    if(!path.isAbsolute(directory)||!statSync(directory).isDirectory())throw Error()
    accessSync(directory,constants.X_OK)
  }catch{throw failure('OPENCODE_DIRECTORY')}
  const env=environment(),file=resolveCli(executable,env),options={cwd:directory,env,signal}
  let phase,major
  function progress(next){
    if(next===phase)return
    phase=next
    try{onProgress?.({phase})}catch{}
  }
  progress('starting')
  await invoke(file,['--version'],{...options,timeout:15000,limit:4096,line:value=>{
    const match=/^(?:opencode\s+)?v?([12])\.\d+\.\d+(?:[-+][\w.+-]+)?$/i.exec(value.trim())
    if(match)major=match[1]
  }})
  if(!major)throw failure('OPENCODE_VERSION')
  const args=['run','--format','json']
  // V2 otherwise delegates to a separate background service which survives cancellation.
  if(major==='2')args.push('--standalone')
  let answer='',message
  function event(value){
    if(!value.trim())return
    let row
    try{row=JSON.parse(value)}catch{return 'OPENCODE_OUTPUT'}
    if(!row||typeof row.type!=='string')return 'OPENCODE_OUTPUT'
    if(row.type==='error')return 'OPENCODE_FAILED'
    if(row.type==='step_start'||row.type==='tool_use'){
      answer=''
      message=undefined
      progress(row.type==='tool_use'?'tool':'running')
      return
    }
    if(row.type!=='text')return
    const part=row.part
    if(!part||typeof part.text!=='string'||(part.type&&part.type!=='text'))return 'OPENCODE_OUTPUT'
    if(message!==part.messageID)answer=''
    message=part.messageID
    answer+=part.text
    if(Buffer.byteLength(answer)>maxText)return 'OPENCODE_LIMIT'
    progress('responding')
  }
  progress('running')
  await invoke(file,args,{...options,input:prompt,timeout:1800000,limit:maxStream,line:event})
  const text=stripVTControlCharacters(answer).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,'').trim()
  if(!text)throw failure('OPENCODE_OUTPUT')
  return {text}
}

module.exports={runOpenCode,discoverOpenCode}
