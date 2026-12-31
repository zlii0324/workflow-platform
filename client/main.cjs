const {app, BrowserWindow, ipcMain, dialog, session, shell, safeStorage, powerMonitor} = require('electron')
const path = require('node:path')
const {pathToFileURL} = require('node:url')
const {spawn} = require('node:child_process')
const {createInterface} = require('node:readline')
const entry = path.join(__dirname, 'dist', 'index.html')
const appIcon = path.join(__dirname, 'dist', 'app-icon.png')
const {createWorkspace} = require('./workspace.cjs')
const {readFileSync,existsSync,mkdirSync,copyFileSync,constants,readdirSync} = require('node:fs')
const {parseEnv} = require('node:util')
const packaged=app.isPackaged
// Only an explicitly marked standalone build owns a local server.
const standalone=packaged && require('./package.json').workflowStandalone===true
const root = packaged?path.join(process.resourcesPath,'backend'):path.resolve(__dirname,'..')
const data=path.join((process.platform==='win32'&&process.env.LOCALAPPDATA)||app.getPath('appData'),'WorkflowStudio')
const envPath=process.env.WF_CONFIG || (packaged?path.join(data,'settings.env'):path.join(__dirname,'.env'))
if(!process.env.WF_CONFIG){
  if(packaged)mkdirSync(data,{recursive:true,mode:0o700})
  try{copyFileSync(path.join(__dirname,'settings.example.env'),envPath,constants.COPYFILE_EXCL)}
  catch(error){if(error.code!=='EEXIST')throw error}
}
const depKeys=['WF_WHEELHOUSE','WF_PIP_INDEX_URL','WF_PIP_CERT','WF_PACKAGE_INDEX','WF_PACKAGE_LOCK','WF_DEPENDENCY_TIMEOUT']
const llmKeys=['WF_LLM_BASE_URL','WF_LLM_MODEL','WF_LLM_PROFILE','WF_LLM_ALLOWED_HOSTS','WF_LLM_API_KEY','WF_LLM_TIMEOUT_SECONDS']
const clientKeys=['WF_OUTPUT_DIR','WF_URL','WF_PUBLIC_KEY','WF_CLIENT_HOME','WF_PORT','WF_LOCAL_PORT','WF_PYTHON',...depKeys,...llmKeys]
const fileConfig=existsSync(envPath)?parseEnv(readFileSync(envPath,'utf8')):{}
const configured=Object.fromEntries(clientKeys.map(key=>[key,process.env[key]??fileConfig[key]]))
// Do not forward credentials or load dotenv files inherited from the server checkout.
const systemKeys=new Set([
  'PATH','SYSTEMROOT','WINDIR','COMSPEC','PATHEXT','TEMP','TMP','TMPDIR','HOME','USERPROFILE',
  'APPDATA','LOCALAPPDATA','LANG','LC_ALL','TZ','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS','XAUTHORITY','SSL_CERT_FILE','SSL_CERT_DIR','HTTP_PROXY','HTTPS_PROXY','NO_PROXY'
])
const pythonEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>systemKeys.has(k.toUpperCase())))
pythonEnv.PYTHON_DOTENV_DISABLED='1'
const config={...configured}
// Keep this object live for signed-in accounts after saving device settings.
const llmEnv={}
function configureSources(){
  Object.assign(config,configured)
  for(const key of llmKeys)llmEnv[key]=config[key]
  // An explicit mirror can only be preceded by an explicitly configured wheelhouse.
  if(packaged&&!config.WF_WHEELHOUSE&&!config.WF_PIP_INDEX_URL&&!config.WF_PACKAGE_INDEX){
    config.WF_WHEELHOUSE=path.join(data,'wheelhouse')
    mkdirSync(config.WF_WHEELHOUSE,{recursive:true,mode:0o700})
    // Respect managed sources and keep an existing wheelhouse untouched.
    const bundled=path.join(process.resourcesPath,'excel-wheels')
    if(!config.WF_PACKAGE_LOCK&&existsSync(bundled)&&
        !readdirSync(config.WF_WHEELHOUSE).some(name=>name.endsWith('.whl'))){
      config.WF_WHEELHOUSE=bundled
    }
  }
}
configureSources()
const localPython=path.join(__dirname,'.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python')
const python=packaged
  ?path.join(process.resourcesPath,'runtime',process.platform==='win32'?'python.exe':'bin/python3.13')
  :config.WF_PYTHON||(existsSync(localPython)?localPython:'python3.13')
const flags=['-E','-s','-B','-X','utf8','-m']
const home=path.resolve(root,config.WF_CLIENT_HOME || (packaged?path.join(data,'client'):path.join(app.getPath('home'),'.workflow-local')))
let win,workspace,runPipe,service,setup,mcp
const settings=()=>require('./local-settings.cjs')
const defaultAddress=()=>standalone?'http://127.0.0.1:'+(config.WF_LOCAL_PORT||'18765'):'http://127.0.0.1:'+(config.WF_PORT||'8001')
let reader
function stopReader(){reader?.close()}
function engineEnv(dir){
  const env={...pythonEnv,WF_CLIENT_HOME:dir,PYTHONUTF8:'1'}
  for(const k of [...depKeys,'WF_OUTPUT_DIR'])if(config[k])env[k]=config[k]
  return env
}
function dispatchEngine(req,dir){
  const {createReader,readActions}=require('./reader.cjs')
  if(!readActions.has(req.action))return send(req,dir)
  reader??=createReader(account=>spawn(python,[...flags,'client.engine.cli','reader'],{
    cwd:root,windowsHide:true,env:engineEnv(account),stdio:['pipe','pipe','ignore']
  }))
  return reader.read(req,dir)
}
async function localSettings(req,admin,dir,authorize){
  const {describe,validate,writeSettings}=settings()
  const defaults={WF_URL:defaultAddress(),...(admin?{WF_OUTPUT_DIR:path.join(dir,'outputs')}:{})}
  if(req.action==='localSettings')return describe(configured,admin,defaults)
  if(req.action==='localSettingsPick'){
    if(!admin||!['WF_OUTPUT_DIR','WF_WHEELHOUSE','WF_PIP_CERT'].includes(req.field))throw Error('不支持该路径。')
    const file=req.field==='WF_PIP_CERT'
    const result=await dialog.showOpenDialog(win,{title:file?'选择内部 CA 证书':'选择目录',properties:file?['openFile']:['openDirectory','createDirectory']})
    return result.canceled?null:result.filePaths[0]
  }
  const patch=validate(req.changes,configured,admin)
  const reconnect=['WF_URL','WF_PUBLIC_KEY'].some(k=>k in patch&&patch[k]!==configured[k])
  const target=settings().checkedValue('WF_URL',(patch.WF_URL??configured.WF_URL)||defaultAddress())
  const detail=reconnect?'保存后将退出当前会话。下次登录会向 '+target+' 发送账号与密码，请独立核对地址与公钥。':
    '新配置从下次操作开始生效。'+('WF_LLM_TIMEOUT_SECONDS' in patch?'正在进行的模型请求仍按原超时设置执行。':'请只使用可信的内网源。')
  const answer=await dialog.showMessageBox(win,{type:'warning',title:'本机配置',message:'确认修改 '+Object.keys(patch).join('、')+'？',
    detail,buttons:['取消','保存并应用'],defaultId:0,cancelId:0,noLink:true})
  if(answer.response!==1)return {cancelled:true}
  // Probe a switch back to the standalone server before replacing a working
  // remote endpoint. Only activate a ready instance once the file is durable.
  const embedded=standalone&&!(patch.WF_URL??configured.WF_URL)
  const staged=reconnect&&embedded&&!service?await launchLocalService():null
  try{
    if(admin&&!await authorize())throw Error('会话或管理员权限已失效，未保存本机配置。')
    writeSettings(envPath,patch,configured)
  }catch(e){
    staged?.stop()
    throw Error(e.code?'无法写入配置，请检查文件权限。':e.message)
  }
  Object.assign(configured,patch)
  configureSources()
  stopReader()
  if(reconnect){
    await workspace.logout()
    if(embedded){
      service=staged||service
      service.activate()
    }else{
      service?.stop()
      service=null
      connect(config.WF_URL||defaultAddress(),config.WF_PUBLIC_KEY)
    }
  }
  return {reconnect}
}
const {createResidents,reviewLoops,progressFlags}=require('./residents.cjs')
function loopNotice({loops,hasRoundEnd,hasLoopExit},background){
  if(!loops.length&&!hasLoopExit)return ''
  const schedule=loops.map(row=>row.name+' · '+(row.count?row.count+' 轮':background?'持续循环':'调试 1 轮')+
    ' · 间隔 '+row.interval_seconds+' 秒')
  if(loops.some(row=>row.group))schedule.push('组内按依赖执行，整组结束后再处理组外下游。')
  if(hasLoopExit)schedule.push('任一退出条件满足时，跳过尚未开始的流程。已启动的并行流程结束后，整个助手退出循环。')
  else if(background&&loops.some(row=>!row.count))schedule.push('未设置退出条件，助手将持续循环，直到手动停止。')
  schedule.push('默认跳过本轮无产出的相关下游。设置了分支条件的连线按条件执行。'+(loops.some(row=>row.count)?'空轮也计入次数。':''))
  if(hasRoundEnd)schedule.push('命中「本轮结束」不会退出循环。有数据的分支仍按连线条件执行。若传递的字段全为空，即使设为「始终执行」也会跳过该分支。')
  schedule.push('写文件、发送消息等操作可能重复执行，请检查去重规则。')
  return schedule.join('\n')+'\n'
}
const residents=createResidents({
  launch:dir=>spawn(python,[...flags,'client.engine.cli','ipc'],{
    cwd:root,windowsHide:true,env:engineEnv(dir),stdio:['pipe','pipe','ignore']
  }),
  publish:jobs=>{if(win&&!win.isDestroyed())win.webContents.send('wf:residents',jobs)},
  confirmStep,
  async confirmStart({name,loops,hasRoundEnd,hasLoopExit,step,items}){
    const schedule=step?'仅「'+step.name+'」可持续执行，其他步骤保留超时限制。':
      '所有步骤均保留超时限制。可在「长期运行助手」中手动停止。'
    const capabilities=[...new Set(items.flatMap(i=>i.capabilities||[]))]
    const answer=await dialog.showMessageBox(win,{type:'warning',title:'启动长期运行助手',
      message:'允许「'+name+'」在后台运行？',
      detail:schedule+'\n'+loopNotice({loops,hasRoundEnd,hasLoopExit},true)+'本次授权覆盖整个助手及所有循环轮次。\n声明的能力：'+(capabilities.join('、')||'无')+
        '\n脚本拥有本机用户权限。请先核对代码和资源占用。客户端打开期间会自动续期。手动停止、退出账号或关闭窗口时任务结束，不会自动重启。',
      buttons:['取消','确认启动'],defaultId:0,cancelId:0,noLink:true})
    return answer.response===1
  }
})
const cli={
  discover:()=>require('./opencode-cli.cjs').discoverOpenCode(),
  progress({phase}){
    if(win&&!win.isDestroyed())win.webContents.send('wf:cli-progress',phase)
  },
  async pick(field){
    const file=field==='executable'
    const result=await dialog.showOpenDialog(win,{title:file?'选择可信的 OpenCode 程序':'选择可信的 OpenCode 工作目录',
      properties:[file?'openFile':'openDirectory']})
    return result.canceled?null:result.filePaths[0]
  },
  async confirm({directory,executable,prompt}){
    const answer=await dialog.showMessageBox(win,{type:'warning',title:'交给 OpenCode CLI',
      message:'允许 OpenCode 在本机执行这项任务？',
      detail:'程序：'+executable+'\n工作目录：'+directory+
        '\n工作目录不限制访问范围。OpenCode 可能加载项目配置、向其模型发送内容，并按已有权限读写文件、联网或操作其他应用。请只使用可信程序和项目。\n\n任务全文\n'+prompt,
      buttons:['取消','交给 OpenCode 执行'],defaultId:0,cancelId:0,noLink:true})
    return answer.response===1
  },
  run:opts=>require('./opencode-cli.cjs').runOpenCode(opts)
}
function connect(url,publicKey) {
  workspace=createWorkspace({url,publicKey,home,send,dispatchEngine,stopReader,confirmRun,chooseFile,localSettings,residents,cli,
    mcp,
    onModelProgress(data){
      if(win&&!win.isDestroyed())win.webContents.send('wf:model-progress',data)
    },
    outputFile:(dir,extensions)=>settings().outputPath(dir,config.WF_OUTPUT_DIR,extensions,false),
    llmEnv,
    safeStorage,
    async confirmHost(host){
      const answer=await dialog.showMessageBox(win,{
        type:'question',title:'确认模型服务',message:'允许连接 '+host+'？',
        detail:'测试和生成请求会将 API Key（若已填写）发送给该主机。请确认这是你信任的模型服务。',
        buttons:['取消','允许连接'],defaultId:0,cancelId:0,noLink:true
      })
      return answer.response===1
    },
    openAdmin:url=>shell.openExternal(url),
    revealConfig:()=>shell.showItemInFolder(envPath),
    control(command){
      if(!runPipe?.writable)return false
      runPipe.write(JSON.stringify({control:command})+'\n')
      return true
    }})
}
async function startService(){
  if(!standalone||config.WF_URL){
    connect(config.WF_URL||'http://127.0.0.1:'+(config.WF_PORT||'8001'),config.WF_PUBLIC_KEY)
    return
  }
  service=await launchLocalService()
  service.activate()
}
async function launchLocalService(){
  const env={...pythonEnv,WF_ENV:'dev',WF_HOST:'127.0.0.1',
    WF_LOCAL_PORT:config.WF_LOCAL_PORT||'18765',WF_SERVER_HOME:path.join(data,'server'),WF_ADMIN:'admin'}
  const server=spawn(python,[...flags,'server.standalone'],{cwd:root,windowsHide:true,env,stdio:['pipe','pipe','ignore']})
  server.stdin.on('error',()=>{})
  const lines=createInterface({input:server.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
  let active=false,stopped=false,event
  function stop(){
    active=false
    app.removeListener('will-quit',stop)
    server.stdin.end()
  }
  function failed(){
    if(stopped)return
    stopped=true
    if(!active)return
    dialog.showErrorBox('本机服务无法运行','请检查安装完整性、本地数据目录权限及端口 '+env.WF_LOCAL_PORT+' 是否已占用。')
    app.exit(1)
  }
  server.once('error',failed)
  server.once('exit',failed)
  async function next(){
    const {value}=await lines.next()
    if(!value||stopped)throw Error('本机服务启动失败，请检查数据权限和端口 '+env.WF_LOCAL_PORT+'。')
    const message=JSON.parse(value)
    if(!message.setup&&!message.ready)throw Error('本机服务响应错误')
    return message
  }
  try{event=await next()}catch(e){stop();throw e}
  function activate(){
    if(!active)app.once('will-quit',stop)
    active=true
    if(event.ready){
      connect('http://127.0.0.1:'+event.port,event.publicKey)
      return
    }
    let pending=false
    setup=async req=>{
      if(req.action==='session')return {ok:true,data:{setup:true}}
      if(pending||req.action!=='setup'||typeof req.password!=='string'||!req.password.trim()||req.password.length<8||req.password.length>128)
        return {ok:false,error:'请设置 8–128 位管理员密码。'}
      pending=true
      server.stdin.write(JSON.stringify({password:req.password})+'\n')
      event=await next()
      setup=null
      activate()
      return workspace.request({action:'login',login:'admin',password:req.password})
    }
  }
  return {activate,stop}
}

async function chooseFile({save,extensions},dir){
  const filters=extensions.length?[{name:extensions.map(ext=>'*.'+ext).join(', '),extensions}]:[]
  if(save){
    const result=await dialog.showSaveDialog(win,{
      title:'选择输出文件',buttonLabel:'选择保存位置',filters,
      defaultPath:settings().outputPath(dir,config.WF_OUTPUT_DIR,extensions)
    })
    return result.canceled?null:result.filePath
  }
  const result=await dialog.showOpenDialog(win,{title:'选择输入文件',filters,properties:['openFile']})
  return result.canceled?null:result.filePaths[0]
}

async function confirmRun(req,dir) {
  let name=req.draft?.name,scope,detail='',critical=false
  let spec=req.draft,resources=[]
  if(!req.draft){
    const result=await dispatchEngine({action:'inspect',uuid:req.uuid,version:req.version},dir)
    if(!result.ok)throw Error(result.error)
    const {items}=result.data
    const root=items.find(i=>i.root)
    name=root.name
    if(root.kind==='assistant'&&req.debug?.mode!=='only'&&(root.loops?.length||req.debug?.mode==='from')){
      const saved=await dispatchEngine({action:'get',uuid:req.uuid,version:req.version},dir)
      if(!saved.ok)throw Error(saved.error)
      spec=saved.data
      resources=items
    }
    if(items.every(i=>['local','generated'].includes(i.origin))){
      scope=items.map(i=>i.hash)
      critical=items.some(i=>i.critical)
      const steps=items.filter(i=>i.kind==='step')
      const capabilities=[...new Set(steps.flatMap(i=>i.capabilities))]
      detail='共 '+steps.length+' 个步骤，声明能力 '+(capabilities.join('、')||'无')+'。\n'
    }
  }else if(req.debug?.mode!=='only'&&spec.nodes?.some(node=>node.loop)){
    const catalog=await dispatchEngine({action:'list'},dir)
    if(!catalog.ok)throw Error(catalog.error)
    resources=[...catalog.data,...(req.generatedWorkflows??[])]
  }
  if(req.debug?.mode==='from'){
    const conditional=spec?.nodes?.some(n=>n.id===req.debug.node&&n.conditions)
    detail+='仅执行起点和下游。'+(conditional?'起点忽略自身分支条件。':'')+'\n'
  }
  if(spec)detail+=loopNotice(reviewLoops(spec,resources,req.debug),false)
  if(scope)detail+='「信任并运行」仅授权本次运行，包含所有步骤和循环轮次。\n'
  const {response}=await dialog.showMessageBox(win,{
    type:'warning',title:'本机执行确认',message:'确认运行「'+String(name||'当前资源')+'」？',
    detail:detail+(req.draft?'本机草稿尚未保存。':'')+'脚本以当前用户权限操作本机，可能访问文件、网络和桌面。仅在审阅并信任代码后继续。',
    buttons:critical?['取消','信任并运行','逐步确认关键操作']:['取消','信任并运行'],cancelId:0,defaultId:0,noLink:true
  })
  return response===1 ? {scope} : response===2
}

async function confirmStep(event) {
  const {response}=await dialog.showMessageBox(win,{
    type:'warning',title:'关键步骤确认',message:'允许执行此步骤？',
    detail:(event.assistant?'长期运行助手 · '+event.assistant+'\n':'')+event.name+
      '\n本次确认适用于此节点的所有轮次。拒绝不会回滚已经完成的操作。',
    buttons:['拒绝','执行此步骤'],cancelId:0,defaultId:0,noLink:true
  })
  return response===1
}

function foregroundProgress(event){
  const {status,execution_id,node_path,uuid,version,name,iteration,at,duration_ms}=event
  if(status!=='skipped'&&status!=='loop_wait'&&status!=='loop_exit'&&!event.loop_exited&&
    !event.no_output&&!event.round_ended&&!event.condition_unmet)return event
  // Skip and interval notifications carry metadata only, never the values
  // used by a branch condition or a previous round's output.
  return {status,execution_id,node_path,uuid,version,name,iteration,at,duration_ms,...progressFlags(event)}
}

function send(req,dir) {
  return new Promise(resolve=>{
    const env=engineEnv(dir)
    // Repeated workflows can produce more progress than an execFile buffer.
    // Consume stdout once, line by line, and keep only the end of stderr.
    const child=spawn(python,[...flags,'client.engine.cli','ipc'],{
      cwd:root,windowsHide:true,env,stdio:['pipe','pipe','pipe']
    })
    let stderr=''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data',data=>{stderr=(stderr+data).slice(-1024)})
    child.once('error',err=>resolve({ok:false,error:err.code==='ENOENT'?
      '找不到解释器，请用 WF_PYTHON 指定本项目的 Python 3.13 路径。':'本地服务启动失败。'}))
    child.stdin.on('error',()=>{})
    if(req.interactive){
      runPipe=child.stdin
      child.once('close',()=>{if(runPipe===child.stdin)runPipe=null})
    }
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
    async function receive(){
      try{
        for await(const line of lines){
          const msg=JSON.parse(line)
          if(typeof msg?.ok==='boolean'){
            child.stdin.end()
            return resolve(msg)
          }
          if(req.interactive && msg?.event==='progress'){
            if(!win.isDestroyed()) win.webContents.send('wf:progress',foregroundProgress(msg.data))
            continue
          }
          if(!req.interactive || msg?.event!=='confirm' ||
             ![msg.uuid,msg.name,msg.version].every(v=>typeof v==='string' && v.trim())){
            throw Error('无效确认事件')
          }
          const accepted=await confirmStep(msg).catch(()=>false)
          child.stdin.write(JSON.stringify({accepted})+'\n')
        }
        // The launch error handler reports a missing Python interpreter.
        if(!child.pid)return
      }catch{
        child.kill()
      }
      resolve({ok:false,error:'本地服务响应无效或意外中止。'+(stderr.trim().split('\n').pop()||'').slice(0,300)})
    }
    receive()
    const body=JSON.stringify(req)+'\n'
    if(req.interactive) child.stdin.write(body)
    else child.stdin.end(body)
  })
}

let quitting=false,closing=false
app.on('before-quit',()=>{quitting=true})
async function closeWindow(event){
  if(workspace?.isRunning()||closing){event.preventDefault();if(!closing)quitting=false;return}
  const count=residents.count()
  if(!count&&!workspace?.cliRunning())return
  event.preventDefault()
  closing=true
  try{
    const {response}=await dialog.showMessageBox(win,{type:'warning',title:'确认关闭工作区',
      message:'停止后台任务并关闭窗口？',
      detail:'长期运行助手 '+count+' 个'+(workspace?.cliRunning()?'，OpenCode CLI 任务 1 个':'')+'。已完成的操作不会撤销。',
      buttons:['取消','停止并关闭'],defaultId:0,cancelId:0,noLink:true})
    if(response!==1){quitting=false;return}
    await Promise.all([residents.halt(),workspace?.stopCli()])
  }catch{quitting=false;return}
  finally{closing=false}
  if(quitting)app.quit()
  else if(!win.isDestroyed())win.close()
}
function createWindow() {

  win = new BrowserWindow({width:1280,height:850,minWidth:940,minHeight:670,
    icon:appIcon,backgroundColor:'#faf9f7',autoHideMenuBar:true,
    webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true,preload:path.join(__dirname,'preload.cjs')}})
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  win.webContents.on('will-navigate',e=>e.preventDefault())
  win.webContents.on('did-start-loading',()=>{mcp.cancelReview();void workspace?.stopCli()})
  win.on('close',closeWindow)
  win.on('closed',()=>{void workspace?.logout()})
  win.loadFile(entry)
}

if(packaged&&!app.requestSingleInstanceLock())app.quit()
else app.whenReady().then(async()=>{
  if(process.platform==='darwin'&&!packaged)app.dock?.setIcon(appIcon)
  app.on('second-instance',()=>{if(win&&!win.isDestroyed()){win.show();win.focus()}})
  mcp=require('./mcp-service.cjs').createMcp({root,data,python,
    publish(review){
      if(!win||win.isDestroyed())return
      if(review){
        if(win.isMinimized())win.restore()
        win.show()
        win.focus()
      }
      win.webContents.send('wf:mcp-review',review)
    },
    refresh(){
      if(win&&!win.isDestroyed())win.webContents.send('wf:mcp-refresh')
    }
  })
  app.once('will-quit',()=>mcp.close())
  await mcp.start()
  await startService()
  powerMonitor.on('resume',()=>void workspace?.resume())
  session.defaultSession.setPermissionRequestHandler((_contents,_permission,done)=>done(false))
  ipcMain.handle('wf:local',async(e,req)=>{
    if(!win || win.isDestroyed() || e.sender!==win.webContents || !e.senderFrame ||
      e.senderFrame!==win.webContents.mainFrame || e.senderFrame.url!==pathToFileURL(entry).href)
      throw Error('拒绝请求')
    if(['mcpStatus','mcpEnable','mcpDisable','mcpDecision'].includes(req?.action))return mcp.request(req)
    if(setup)return setup(req)
    const reply=await workspace.request(req)
    if(req?.action==='login'&&reply.code==='UNAVAILABLE'&&!service){
      return {...reply,error:reply.error+' 请在「本机配置」核对 WF_URL。配置位置 '+envPath}
    }
    return reply
  })
  createWindow()
  app.on('activate',()=>{if(BrowserWindow.getAllWindows().length===0)createWindow()})
}).catch(e=>{dialog.showErrorBox('无法启动工作流平台',e.message);app.quit()})
app.on('window-all-closed',()=>{if(process.platform!=='darwin')app.quit()})
