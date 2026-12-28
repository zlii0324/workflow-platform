const {app, BrowserWindow, ipcMain, dialog, session} = require('electron')
const path = require('node:path')
const {pathToFileURL} = require('node:url')
const {execFile} = require('node:child_process')
const {createInterface} = require('node:readline')
const entry = path.join(__dirname, 'dist', 'index.html')
const {createWorkspace} = require('./workspace.cjs')
const {readFileSync,existsSync} = require('node:fs')
const {parseEnv} = require('node:util')
const root = path.resolve(__dirname,'..')
function settings() {
  const envPath = path.join(root,'.env')
  const config = existsSync(envPath) ? parseEnv(readFileSync(envPath,'utf8')) : {}
  return {
    url:process.env.WF_URL || config.WF_URL || 'http://127.0.0.1:'+(process.env.WF_PORT || config.WF_PORT || '8001'),
    publicKey:process.env.WF_PUBLIC_KEY || config.WF_PUBLIC_KEY
  }
}
const {url,publicKey} = settings()
const home = path.resolve(root,process.env.WF_CLIENT_HOME || path.join(app.getPath('home'),'.workflow-local'))
let win, workspace

async function confirmRun(req) {
  const {response}=await dialog.showMessageBox(win,{
    type:'warning',title:'本机执行确认',message:'确认运行此版本及其引用的所有步骤？',
    detail:'资源 '+String(req.uuid)+'  v'+String(req.version)+'\n脚本以当前用户权限操作本机，可能访问文件、网络和桌面。仅在审阅并信任代码后继续。',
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
    const env = {...process.env, WF_CLIENT_HOME:dir, PYTHONUTF8:'1'}
    delete env.WF_ADMIN_PASSWORD
    delete env.WF_SECRET
    const child=execFile(process.env.WF_PYTHON || 'python3.13', ['-m','client.cli','ipc'], {
      cwd:root, windowsHide:true,
      env,encoding:'utf8',maxBuffer:128*1024*1024
    }, (err,stdout,stderr)=>{
      if(!err)return
      resolve({ok:false,error:err.code==='ENOENT'?'找不到解释器，请用 WF_PYTHON 指定本项目的 Python 3.13 路径。':
        '本地服务无响应。请检查 Python 路径、依赖及客户端配置。'+(stderr?.trim().split('\n').pop()||'').slice(0,300)})
    })
    child.stdin.on('error',()=>{})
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
  workspace = createWorkspace({url,publicKey,home,send,confirmRun})
  win = new BrowserWindow({width:1280,height:850,minWidth:940,minHeight:670,
    backgroundColor:'#f7f8fb',autoHideMenuBar:true,
    webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true,preload:path.join(__dirname,'preload.cjs')}})
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}))
  win.webContents.on('will-navigate',e=>e.preventDefault())
  win.on('close',e=>{if(workspace.isRunning())e.preventDefault()})
  win.on('closed',()=>{void workspace.logout()})
  win.loadFile(entry)
}

app.whenReady().then(()=>{
  session.defaultSession.setPermissionRequestHandler((_contents,_permission,done)=>done(false))
  ipcMain.handle('wf:local',async(e,req)=>{
    if(!win || win.isDestroyed() || e.sender!==win.webContents || !e.senderFrame ||
      e.senderFrame!==win.webContents.mainFrame || e.senderFrame.url!==pathToFileURL(entry).href)
      throw Error('拒绝请求')
    return workspace.request(req)
  })
  createWindow()
  app.on('activate',()=>{if(BrowserWindow.getAllWindows().length===0)createWindow()})
})
app.on('window-all-closed',()=>{if(process.platform!=='darwin')app.quit()})
