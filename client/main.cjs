const {app, BrowserWindow, ipcMain, dialog, session, shell, safeStorage} = require('electron')
const path = require('node:path')
const {pathToFileURL} = require('node:url')
const {execFile,spawn} = require('node:child_process')
const {createInterface} = require('node:readline')
const entry = path.join(__dirname, 'dist', 'index.html')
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
const llmKeys=['WF_LLM_BASE_URL','WF_LLM_MODEL','WF_LLM_PROFILE','WF_LLM_ALLOWED_HOSTS','WF_LLM_API_KEY']
const clientKeys=['WF_URL','WF_PUBLIC_KEY','WF_CLIENT_HOME','WF_PORT','WF_LOCAL_PORT','WF_PYTHON',...depKeys,...llmKeys]
const fileConfig=existsSync(envPath)?parseEnv(readFileSync(envPath,'utf8')):{}
const config=Object.fromEntries(clientKeys.map(key=>[key,process.env[key]??fileConfig[key]]))
// Do not forward credentials or load dotenv files inherited from the server checkout.
const systemKeys=new Set([
  'PATH','SYSTEMROOT','WINDIR','COMSPEC','PATHEXT','TEMP','TMP','TMPDIR','HOME','USERPROFILE',
  'APPDATA','LOCALAPPDATA','LANG','LC_ALL','TZ','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS','XAUTHORITY','SSL_CERT_FILE','SSL_CERT_DIR','HTTP_PROXY','HTTPS_PROXY','NO_PROXY'
])
const pythonEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>systemKeys.has(k.toUpperCase())))
pythonEnv.PYTHON_DOTENV_DISABLED='1'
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
const localPython=path.join(__dirname,'.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python')
const python=packaged
  ?path.join(process.resourcesPath,'runtime',process.platform==='win32'?'python.exe':'bin/python3.13')
  :config.WF_PYTHON||(existsSync(localPython)?localPython:'python3.13')
const flags=['-E','-s','-B','-X','utf8','-m']
const home=path.resolve(root,config.WF_CLIENT_HOME || (packaged?path.join(data,'client'):path.join(app.getPath('home'),'.workflow-local')))
let win,workspace,runPipe,server,setup
function connect(url,publicKey) {
  workspace=createWorkspace({url,publicKey,home,send,confirmRun,chooseFile,
    llmEnv:Object.fromEntries(llmKeys.map(key=>[key,config[key]])),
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
  const env={...pythonEnv,WF_ENV:'dev',WF_HOST:'127.0.0.1',
    WF_LOCAL_PORT:config.WF_LOCAL_PORT||'18765',WF_SERVER_HOME:path.join(data,'server'),WF_ADMIN:'admin'}
  server=spawn(python,[...flags,'server.standalone'],{cwd:root,windowsHide:true,env,stdio:['pipe','pipe','ignore']})
  server.stdin.on('error',()=>{})
  const lines=createInterface({input:server.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
  let quitting=false
  app.once('before-quit',()=>{quitting=true;server.stdin.end()})
  const stopped=()=>{
    if(quitting)return
    quitting=true
    dialog.showErrorBox('本机服务无法运行','请检查安装完整性、本地数据目录权限及端口 '+env.WF_LOCAL_PORT+' 是否已占用。')
    app.exit(1)
  }
  server.once('error',stopped)
  server.once('exit',stopped)
  async function next(){
    const {value}=await lines.next()
    if(!value)throw Error('本机服务启动失败')
    const event=JSON.parse(value)
    if(event.setup){
      let pending=false
      setup=async req=>{
        if(req.action==='session')return {ok:true,data:{setup:true}}
        if(pending||req.action!=='setup'||typeof req.password!=='string'||!req.password.trim()||req.password.length<8||req.password.length>128)
          return {ok:false,error:'请设置 8–128 位管理员密码。'}
        pending=true
        server.stdin.write(JSON.stringify({password:req.password})+'\n')
        await next()
        setup=null
        return workspace.request({action:'login',login:'admin',password:req.password})
      }
    }else if(event.ready){
      connect('http://127.0.0.1:'+event.port,event.publicKey)
    }else throw Error('本机服务响应错误')
  }
  await next()
}

async function chooseFile({save,extensions}){
  const filters=extensions.length?[{name:extensions.map(ext=>'*.'+ext).join(', '),extensions}]:[]
  if(save){
    const result=await dialog.showSaveDialog(win,{
      title:'选择输出文件',buttonLabel:'选择保存位置',filters,
      defaultPath:'处理结果'+(extensions.length?'.'+extensions[0]:'')
    })
    return result.canceled?null:result.filePath
  }
  const result=await dialog.showOpenDialog(win,{title:'选择输入文件',filters,properties:['openFile']})
  return result.canceled?null:result.filePaths[0]
}

async function confirmRun(req) {
  const {response}=await dialog.showMessageBox(win,{
    type:'warning',title:'本机执行确认',message:'确认运行此版本及其引用的所有步骤？',
    detail:(req.draft?'未发布的本机草稿 · ':'资源 ')+String(req.uuid)+'  v'+String(req.version)+'\n脚本以当前用户权限操作本机，可能访问文件、网络和桌面。仅在审阅并信任代码后继续。',
    buttons:['取消','信任并运行'],cancelId:0,defaultId:0,noLink:true
  })
  return response===1
}

async function confirmStep(event) {
  const {response}=await dialog.showMessageBox(win,{
    type:'warning',title:'关键步骤确认',message:'允许执行此步骤？',
    detail:event.name+'   v'+event.version+'\nUUID  '+event.uuid+
      '\n本次确认仅对当前步骤有效。拒绝不会回滚已经完成的操作。',
    buttons:['拒绝','执行此步骤'],cancelId:0,defaultId:0,noLink:true
  })
  return response===1
}

function send(req,dir) {
  return new Promise(resolve=>{
    const env = {...pythonEnv, WF_CLIENT_HOME:dir, PYTHONUTF8:'1'}
    for(const k of depKeys)
      if(config[k])env[k]=config[k]
    const child=execFile(python,[...flags,'client.engine.cli','ipc'], {
      cwd:root, windowsHide:true,
      env,encoding:'utf8',maxBuffer:128*1024*1024
    }, (err,stdout,stderr)=>{
      if(!err)return
      resolve({ok:false,error:err.code==='ENOENT'?'找不到解释器，请用 WF_PYTHON 指定本项目的 Python 3.13 路径。':
        '本地服务无响应。请检查 Python 路径、依赖及客户端配置。'+(stderr?.trim().split('\n').pop()||'').slice(0,300)})
    })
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
            if(!win.isDestroyed()) win.webContents.send('wf:progress',msg.data)
            continue
          }
          if(!req.interactive || msg?.event!=='confirm' ||
             ![msg.uuid,msg.name,msg.version].every(v=>typeof v==='string' && v.trim())){
            throw Error('无效确认事件')
          }
          const accepted=await confirmStep(msg).catch(()=>false)
          child.stdin.write(JSON.stringify({accepted})+'\n')
        }
        // execFile reports a more specific message if launching Python failed.
        if(!child.pid)return
      }catch{
        child.kill()
      }
      resolve({ok:false,error:'本地服务响应无效或意外中止。'})
    }
    receive()
    const body=JSON.stringify(req)+'\n'
    if(req.interactive) child.stdin.write(body)
    else child.stdin.end(body)
  })
}

function createWindow() {

  win = new BrowserWindow({width:1280,height:850,minWidth:940,minHeight:670,
    backgroundColor:'#f7f8fb',autoHideMenuBar:true,
    webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true,preload:path.join(__dirname,'preload.cjs')}})
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  win.webContents.on('will-navigate',e=>e.preventDefault())
  win.on('close',e=>{if(workspace?.isRunning())e.preventDefault()})
  win.on('closed',()=>{void workspace?.logout()})
  win.loadFile(entry)
}

if(packaged&&!app.requestSingleInstanceLock())app.quit()
else app.whenReady().then(async()=>{
  app.on('second-instance',()=>{if(win&&!win.isDestroyed()){win.show();win.focus()}})
  await startService()
  session.defaultSession.setPermissionRequestHandler((_contents,_permission,done)=>done(false))
  ipcMain.handle('wf:local',async(e,req)=>{
    if(!win || win.isDestroyed() || e.sender!==win.webContents || !e.senderFrame ||
      e.senderFrame!==win.webContents.mainFrame || e.senderFrame.url!==pathToFileURL(entry).href)
      throw Error('拒绝请求')
    if(setup)return setup(req)
    const reply=await workspace.request(req)
    if(req?.action==='login'&&reply.code==='UNAVAILABLE'&&!server){
      return {...reply,error:reply.error+' 请在 '+envPath+' 中核对 WF_URL，保存后重启客户端。'}
    }
    return reply
  })
  createWindow()
  app.on('activate',()=>{if(BrowserWindow.getAllWindows().length===0)createWindow()})
}).catch(e=>{dialog.showErrorBox('无法启动工作流平台',e.message);app.quit()})
app.on('window-all-closed',()=>{if(process.platform!=='darwin')app.quit()})
