import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,constants} from 'node:fs'
import {createRequire} from 'node:module'
import {runInNewContext} from 'node:vm'
import {Readable,PassThrough} from 'node:stream'
import {EventEmitter} from 'node:events'
import path from 'node:path'
import {pathToFileURL} from 'node:url'

const source=readFileSync(new URL('../main.cjs',import.meta.url),'utf8')
const load=createRequire(import.meta.url)

// Exercise startup without touching the developer's .env, starting a GUI or binding ports.
async function boot({packaged=false,standalone,env={},settings,platform='darwin',venv=false,bundled=false}={}){
  const resources=path.resolve('resources')
  const root=packaged?path.join(resources,'backend'):path.resolve('checkout')
  const appPath=packaged?path.join(resources,'app'):path.join(root,'client')
  const home=path.resolve('profile')
  const config=env.WF_CONFIG||(packaged?path.join(home,'WorkflowStudio','settings.env'):path.join(appPath,'.env'))
  const files=new Map([[path.join(root,'.env'),'WF_URL=https://server-config.invalid/']])
  if(bundled)files.set(path.join(resources,'excel-wheels'),'')
  if(venv)files.set(path.join(appPath,'.venv',platform==='win32'?'Scripts/python.exe':'bin/python'),'')
  if(settings!==undefined)files.set(config,settings)
  let ready,workspace,handler,window
  const calls=[],powerMonitor=new EventEmitter()
  let resumes=0,started=false
  const overrides={
    './mcp-service.cjs':{createMcp:()=>({
      start(){started=true},close(){},cancelReview(){},
      request:async()=>({ok:true,data:{enabled:started}})
    })},
    './residents.cjs':load('../residents.cjs'),
    './package.json':{workflowStandalone:standalone},
    './workspace.cjs':{createWorkspace(opts){
      workspace=opts
      return {request:async()=>({ok:false,code:'UNAVAILABLE',error:'未连接'}),resume:()=>resumes++}
    }},
    'node:fs':{
      constants,mkdirSync(){},readdirSync:()=>[],existsSync:file=>files.has(file),
      copyFileSync(src,dst,flags){
        assert.equal(src,path.join(appPath,'settings.example.env'))
        assert.equal(dst,config)
        assert.equal(flags,constants.COPYFILE_EXCL)
        if(files.has(dst))throw Object.assign(Error(),{code:'EEXIST'})
        files.set(dst,'WF_URL=')
      },
      readFileSync(file){assert.equal(file,config);return files.get(file)}
    },
    'node:child_process':{
      spawn(python,args,opts){
        calls.push({python,args,opts})
        const response=args.at(-1)==='server.standalone'?
          '{"ready":true,"port":18765,"publicKey":"local"}\n':'{"ok":true,"data":[]}\n'
        return Object.assign(new EventEmitter(),{
          pid:1,stdin:new PassThrough(),stdout:Readable.from([response]),stderr:new PassThrough()
        })
      }
    },
    electron:{
      powerMonitor,
      app:{isPackaged:packaged,requestSingleInstanceLock:()=>true,getPath:()=>home,
        on(){},once(){},whenReady:()=>({then(cb){return ready=cb()}})},
      BrowserWindow:class extends EventEmitter{
        constructor(){super();window=this}
        webContents={on(){},setWindowOpenHandler(){}}
        loadFile(file){this.webContents.mainFrame={url:pathToFileURL(file).href}}
        isDestroyed(){return false}
      },
      ipcMain:{handle(_channel,cb){handler=cb}},
      shell:{showItemInFolder:file=>file},
      session:{defaultSession:{setPermissionRequestHandler(){}}}
    }
  }
  const context={__dirname:appPath,require:id=>overrides[id]??load(id),
    process:{platform,resourcesPath:resources,env:{
      WF_SECRET:'server',WF_DATABASE_URL:'private',WF_ADMIN_PASSWORD:'hidden',
      WF_LLM_API_KEY:'model',PATH:'/bin',...env
    }}
  }
  runInNewContext(source,context)
  await ready
  assert.ok(started)
  powerMonitor.emit('resume')
  assert.equal(resumes,1)
  const login=()=>handler({sender:window.webContents,senderFrame:window.webContents.mainFrame},{action:'login'})
  return {workspace,calls,config,root,login,loopNotice:context.loopNotice,foregroundProgress:context.foregroundProgress}
}

test('循环确认区分本轮结束、退出整个助手和只调试一轮',async()=>{
  const {loopNotice}=await boot()
  const loops=[{name:'检查邮件',interval_seconds:10}]
  const manual=loopNotice({loops,hasRoundEnd:true},true)
  assert.match(manual,/未设置退出条件.*持续循环.*手动停止/)
  assert.match(manual,/「本轮结束」.*不会退出循环/)
  assert.match(manual,/有数据的分支仍按连线条件执行.*全为空.*「始终执行」.*跳过/)
  const review={loops,hasLoopExit:true}
  assert.match(loopNotice(review,true),/任一退出条件满足.*整个助手退出循环/)
  assert.doesNotMatch(loopNotice(review,true),/未设置退出条件/)
  assert.match(loopNotice(review,false),/调试 1 轮/)
  assert.doesNotMatch(loopNotice({loops},false),/手动停止/)
  assert.equal(loopNotice({loops:[]},true),'')
})

test('主进程只向前台转发触发退出、已跳过和退出结果的元数据',async()=>{
  const {foregroundProgress}=await boot()
  const values={inputs:'private-input',outputs:'private-result',
    exit_loop:{op:'eq',path:'/private-field',value:'private-value'}}
  for(const status of ['loop_exit','skipped','success']){
    const node_path=status==='success'?[]:['check']
    const event=foregroundProgress({status,node_path,loop_exited:true,...values})
    assert.equal(event.status,status)
    assert.equal(event.loop_exited,true)
    assert.doesNotMatch(JSON.stringify(event),/private-/)
    const malformed=foregroundProgress({status,node_path,loop_exited:'private-value',...values})
    assert.equal(malformed.loop_exited,undefined)
    assert.doesNotMatch(JSON.stringify(malformed),/private-/)
  }
  assert.equal(foregroundProgress({status:'success',node_path:['check'],outputs:123}).outputs,123)
})

test('开发版只读 client/.env，使用仓库根和 client.engine.cli，隔离服务端配置',async()=>{
  const {workspace,calls,config,root}=await boot({settings:'WF_PORT=8012\nWF_PYTHON=/local/python\nWF_WHEELHOUSE=/approved'})
  assert.equal(config,path.join(root,'client','.env'))
  assert.equal(workspace.revealConfig(),config)
  assert.equal(workspace.url,'http://127.0.0.1:8012')
  assert.equal(calls.length,0)
  await workspace.send({action:'list'},'/my-account')
  const {args,opts,python}=calls[0]
  assert.equal(python,'/local/python')
  assert.deepEqual(Array.from(args.slice(-3)),['-m','client.engine.cli','ipc'])
  assert.equal(opts.cwd,root)
  assert.equal(opts.env.WF_CLIENT_HOME,'/my-account')
  assert.equal(opts.env.WF_WHEELHOUSE,'/approved')
  assert.equal(opts.env.PYTHON_DOTENV_DISABLED,'1')
  assert.equal(opts.env.WF_LLM_API_KEY,undefined)
  assert.equal(workspace.llmEnv.WF_LLM_API_KEY,'model')
  for(const key of ['WF_ADMIN_PASSWORD','WF_SECRET','WF_DATABASE_URL']){
    assert.equal(opts.env[key],undefined)
    assert.equal(workspace.llmEnv[key],undefined)
  }
})

test('开发版能直接找到 Windows 和 macOS 的客户端虚拟环境',async()=>{
  for(const platform of ['win32','darwin']){
    const {workspace,calls,root}=await boot({platform,venv:true})
    await workspace.send({action:'list'},'/account')
    const exe=platform==='win32'?'Scripts/python.exe':'bin/python'
    assert.equal(calls[0].python,path.join(root,'client','.venv',exe))
  }
})

test('标准包默认连接独立服务，不允许配置或字符串标记开启内置服务',async()=>{
  for(const standalone of [undefined,false,'true']){
    const {calls,workspace,config,login,root}=await boot({packaged:true,standalone,env:{WF_STANDALONE:'true'}})
    assert.equal(workspace.url,'http://127.0.0.1:8001')
    assert.equal(calls.length,0)
    assert.equal(path.basename(config),'settings.env')
    assert.ok((await login()).error.includes(config))
    await workspace.send({action:'list'},'/account')
    assert.equal(calls[0].opts.cwd,root)
    assert.equal(path.basename(root),'backend')
    assert.equal(path.basename(calls[0].python),'python3.13')
  }
})

test('只有单机安装包在未指定 WF_URL 时启动本机服务',async()=>{
  const {calls,workspace}=await boot({packaged:true,standalone:true})
  assert.equal(calls.length,1)
  assert.equal(calls[0].args.at(-1),'server.standalone')
  assert.equal(calls[0].opts.env.WF_ADMIN_PASSWORD,undefined)
  assert.equal(calls[0].opts.env.WF_SECRET,undefined)
  assert.equal(workspace.url,'http://127.0.0.1:18765')
  assert.equal(workspace.publicKey,'local')
  const configured=await boot({packaged:true,standalone:true,settings:'WF_URL=https://team.intra'})
  assert.equal(configured.calls.length,0)
  assert.equal(configured.workspace.url,'https://team.intra')
})

test('WF_CONFIG 可指定客户端配置，进程环境优先',async()=>{
  const {workspace,calls}=await boot({env:{WF_CONFIG:'/custom/client.env',WF_URL:'https://override.intra'},
    settings:'WF_URL=https://team.intra\nWF_PUBLIC_KEY=approved'})
  assert.equal(workspace.revealConfig(),'/custom/client.env')
  assert.equal(workspace.url,'https://override.intra')
  assert.equal(workspace.publicKey,'approved')
  assert.equal(calls.length,0)
})

test('pip Simple 镜像和 CA 只传给客户端引擎，不继承环境中的 pip 或 npm 设置',async()=>{
  const inherited={
    PIP_INDEX_URL:'https://unapproved.invalid/simple/',PIP_EXTRA_INDEX_URL:'https://extra.invalid/',
    PIP_CONFIG_FILE:'/custom/pip.conf',PIP_CERT:'/external.pem',PIP_TRUSTED_HOST:'unapproved.invalid',
    npm_config_registry:'https://npm.invalid/'
  }
  const settings='WF_PIP_INDEX_URL=https://approved.invalid/simple/\nWF_PIP_CERT=/local/company.pem'
  const {workspace,calls}=await boot({packaged:true,standalone:true,bundled:true,env:inherited,settings})
  await workspace.send({action:'list'},'/account')
  const [server,engine]=calls.map(c=>c.opts.env)
  assert.equal(engine.WF_PIP_INDEX_URL,'https://approved.invalid/simple/')
  assert.equal(engine.WF_PIP_CERT,'/local/company.pem')
  assert.equal(engine.WF_WHEELHOUSE,undefined)
  for(const env of [server,workspace.llmEnv]){
    assert.equal(env.WF_PIP_INDEX_URL,undefined)
    assert.equal(env.WF_PIP_CERT,undefined)
  }
  for(const key of Object.keys(inherited)){
    for(const env of [server,workspace.llmEnv,engine])assert.equal(env[key],undefined)
  }
})

test('显式 Wheel 目录可与内网源共用，只有未配置来源时才回退到内置轮包',async()=>{
  async function childEnv(env){
    const {workspace,calls}=await boot({packaged:true,bundled:true,env})
    await workspace.send({action:'list'},'/account')
    return calls[0].opts.env
  }
  const custom=await childEnv({WF_WHEELHOUSE:'/local/approved',WF_PIP_INDEX_URL:'https://approved.invalid/simple/'})
  assert.equal(custom.WF_WHEELHOUSE,'/local/approved')
  assert.equal(custom.WF_PIP_INDEX_URL,'https://approved.invalid/simple/')
  const locked=await childEnv({WF_PACKAGE_INDEX:'https://approved.invalid/wheels/',WF_PACKAGE_LOCK:'/lock.json'})
  assert.equal(locked.WF_WHEELHOUSE,undefined)
  const fallback=await childEnv({PIP_INDEX_URL:'https://ignored.invalid/simple/'})
  assert.equal(path.basename(fallback.WF_WHEELHOUSE),'excel-wheels')
  assert.equal(fallback.PIP_INDEX_URL,undefined)
  assert.equal(fallback.WF_PIP_INDEX_URL,undefined)
})
