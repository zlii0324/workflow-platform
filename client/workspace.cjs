// Only the Electron main process holds the bearer token and chooses the local directory.
const path = require('node:path')
const fs = require('node:fs')
const {createHash,randomUUID} = require('node:crypto')
const {createAiSettings} = require('./ai-settings.cjs')
const {createChatStore} = require('./chat-store.cjs')
const settingsActions=new Set(['llmSettings','llmSettingsOpenCode','llmSettingsSave','llmSettingsReset','llmSettingsTest'])
const localReads = new Set(['browse','history','list','get','inspect','outputFile'])
const categoryWrites = new Set(['categoryCreate','categoryDelete'])
const catalogWrites = [...categoryWrites,'resourceDelete']
const cliChanges = ['cliPick','cliBrowse','cliSavePaths','cliRun']
const cliFields = ['directory','executable']
const activeResidentStates = new Set(['starting','running','waiting','exiting','stopping'])
const localActions = new Set([...localReads,...catalogWrites,'save','run','draftGet','draftPut','draftDelete'])
const remoteFields = new Map([
  ['preflight',['uuid','version']], ['upload',['uuid','version','selected']],
  ['library',[]], ['download',['id','uuid','version']], ['access',['id']], ['recipients',['id','query']],
  ['share',['id','user_ids','revoke']], ['delegate',['id','paths','revoke']]
])
const success = data => ({ok:true,data})
const denied = () => ({ok:false,code:'AUTH_REQUIRED',error:'会话已失效，请重新登录。'})
const busy = () => ({ok:false,code:'BUSY',error:'请等待当前操作完成。'})
const cancelled = () => ({ok:false,code:'CANCELLED',error:'已停止等待模型回复。已发送的请求仍可能产生费用。'})
const unavailable = () => ({ok:false,code:'UNAVAILABLE',error:'无法连接登录服务，请检查服务器和网络后重试。'})
const accessLifetime=60*60*1000, renewBefore=10*60*1000, retryDelay=30000

// The local reader is shared and cannot abort one candidate lookup. Release
// the caller immediately and let the cancelled operation discard a late reply.
async function waitForModel(task,signal){
  if(!signal)return task
  const stopped=Promise.withResolvers()
  const onAbort=()=>stopped.reject(signal.reason)
  signal.addEventListener('abort',onAbort,{once:true})
  try{return await Promise.race([task,stopped.promise])}
  finally{signal.removeEventListener('abort',onAbort)}
}

function serverURL(value) {
  const url = new URL(value)
  const loopback = ['127.0.0.1','localhost','[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol==='https:' || (url.protocol==='http:' && loopback))) {
    throw Error('登录服务须使用 HTTPS 或本机回环地址。')
  }
  return url.href.replace(/\/+$/, '')
}

// Keep chooser results in this login only. A renderer may commit a path it
// browsed for, but cannot select a different program by typing an IPC payload.
function validCliPath(value){
  return typeof value==='string'&&value.length<=32768&&path.isAbsolute(value)&&
    !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)
}
function cliPreferences(dir,cli){
  const file=path.join(dir,'cli-paths.json')
  const detected=cli.discover?.()??'opencode'
  let paths={directory:'',executable:detected}
  try{
    const info=fs.lstatSync(file,{throwIfNoEntry:false})
    if(info){
      if(!info.isFile()||info.size>256*1024)throw Error()
      const {directory,executable}=JSON.parse(fs.readFileSync(file,'utf8'))
      if(directory!==''&&!validCliPath(directory)||
         executable!==''&&executable!==detected&&!validCliPath(executable))throw Error()
      paths={directory,executable}
    }
  }catch{throw Error('无法读取本机 OpenCode 配置，请检查账号目录中的 cli-paths.json。')}
  const allowed={directory:new Set(['',paths.directory]),executable:new Set(['',detected,paths.executable])}
  function save({directory,executable}){
    if(!allowed.directory.has(directory)||!allowed.executable.has(executable))
      throw Error('请通过系统选择窗口指定 OpenCode 程序和工作目录。')
    const tmp=file+'.'+randomUUID()+'.tmp'
    try{
      fs.mkdirSync(dir,{recursive:true,mode:0o700})
      fs.writeFileSync(tmp,JSON.stringify({directory,executable}),{flag:'wx',mode:0o600})
      fs.renameSync(tmp,file)
    }catch{
      try{fs.unlinkSync(tmp)}catch{}
      throw Error('无法保存 OpenCode 配置，请检查本机工作区权限。')
    }
    Object.assign(paths,{directory,executable})
    return {...paths}
  }
  return {paths,allowed,save}
}

function createWorkspace({url,publicKey,home,send,dispatchEngine=send,stopReader,confirmRun,control,llmEnv,onModelProgress,safeStorage,confirmHost,openAdmin,revealConfig,chooseFile,outputFile,localSettings,mcp,residents,cli,fetchImpl=fetch}) {
  let base
  try { base = serverURL(url) } catch { /* Report configuration errors on login. */ }
  let current = null, signingIn = false, running = false, loginEpoch = 0

  async function api(endpoint,token,body,signal) {
    const headers = {Accept:'application/json'}
    const timeout = AbortSignal.timeout(8000)
    if (endpoint==='login') headers['X-Workflow-Desktop']='1'
    if (token) headers.Authorization = 'Bearer '+token
    if (body) headers['Content-Type'] = 'application/json'
    return fetchImpl(base+'/api/'+endpoint,{
      method:body?'POST':'GET', headers, body:JSON.stringify(body),
      redirect:'error', signal:signal?AbortSignal.any([signal,timeout]):timeout
    })
  }

  async function login({login,password}) {
    if (!base) return {ok:false,error:'请将 WF_URL 配置为 HTTPS 或本机回环地址。'}
    if (typeof login!=='string' || !login.trim() || typeof password!=='string' || !password)
      return {ok:false,error:'请填写账号和密码。'}
    if (current) return {ok:false,error:'请先退出当前账号。'}
    signingIn = true
    const epoch=loginEpoch
    try {
      // Count from before the request, so the client refreshes conservatively.
      const expires=Date.now()+accessLifetime
      const res = await api('login',null,{login:login.trim(),password})
      if ([400,401,403].includes(res.status)) return {ok:false,error:'账号或密码错误，或账号已停用。'}
      if (!res.ok) return unavailable()
      const {user,token,refresh_token,public_key} = await res.json()
      const pinned=publicKey?.trim().toLowerCase()
      if (pinned && pinned!==public_key?.toLowerCase())
        return {ok:false,error:'服务器签名公钥不匹配，请联系管理员确认 WF_PUBLIC_KEY。'}
      if (!user?.is_active || typeof token!=='string' || !token ||
          typeof user.uuid!=='string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(user.uuid))
        return unavailable()
      const site = createHash('sha256').update(base).digest('hex').slice(0,16)
      const next={token,user,publicKey:pinned||public_key,expires,dir:path.join(home,'accounts',site,user.uuid)}
      // Older servers issue only an access token. Never retain the password.
      if(typeof refresh_token==='string'&&refresh_token)next.refreshToken=refresh_token
      if(epoch!==loginEpoch){void revoke(next);return denied()}
      next.ai=createAiSettings({dir:next.dir,defaults:llmEnv,safeStorage,confirmHost})
      next.chats=createChatStore(next.dir,safeStorage)
      await residents?.attach(next.dir,next.expires)
      if(epoch!==loginEpoch){residents?.detach(next.dir,false);void revoke(next);return denied()}
      current=next
      // Only this in-process closure can dispatch account operations for MCP.
      mcp?.bind((req,signal)=>dispatch(req,{session:next,signal}))
      schedule(next)
      return success(user)
    } catch { return unavailable() }
    finally { signingIn = false }
  }

  function clearSession(session,keepLocal=false){
    if(session&&session===current){
      current=null
      clearTimeout(session.timer)
      session.renewal?.abort()
      if(running)control?.('cancel')
      residents?.detach(session.dir,keepLocal)
      session.cliTask?.controller.abort()
      mcp?.bind(null)
      session.generation?.abort()
      session.generation=null
      stopReader?.()
    }
  }
  // This clock belongs to the main process. It keeps running when the window
  // is minimized or a long foreground run suspends renderer session checks.
  function schedule(session,retry=false){
    clearTimeout(session.timer)
    const remaining=session.expires-Date.now()
    const delay=retry?Math.min(retryDelay,remaining>0?remaining:retryDelay)
      :remaining-(session.refreshToken?renewBefore:0)
    session.timer=setTimeout(()=>void renew(session),Math.max(0,delay))
    session.timer.unref()
  }
  function resume(){
    if(!current)return
    if(current.expires-Date.now()<=(current.refreshToken?renewBefore:0))return renew(current)
    // Some platforms pause monotonic timers during sleep. Recalculate even
    // when the credential still has time left.
    schedule(current)
  }
  function locked(session){
    // A network outage past access expiry locks the workspace until the next
    // successful refresh. Do not send the renderer back to the login form.
    return current===session&&session.refreshToken&&session.expires<=Date.now()
      ?{ok:false,code:'UNAVAILABLE',error:'暂时无法续期。请检查网络和登录服务，连接恢复后将自动重试。'}
      :denied()
  }
  function renew(session){
    if(session!==current)return denied()
    if(!session.refreshToken){
      clearSession(session,true)
      return denied()
    }
    if(session.refreshing)return session.refreshing
    session.renewal=new AbortController()
    session.refreshing=refresh(session,session.renewal.signal).then(result=>{
      session.renewal=null
      session.refreshing=null
      if(current!==session)return denied()
      if(!result.ok&&session.expires<=Date.now()){
        session.cliTask?.controller.abort()
      }
      schedule(session,!result.ok)
      return result
    })
    return session.refreshing
  }
  async function refresh(session,signal){
    try{
      const expires=Date.now()+accessLifetime
      const res=await api('session/refresh',session.refreshToken,{},signal)
      if(session!==current)return denied()
      if(res.status===401||res.status===403){clearSession(session);return denied()}
      if(!res.ok)return unavailable()
      const {user,token,refresh_token}=await res.json()
      if(session!==current)return denied()
      if(!user?.is_active||user.uuid!==session.user.uuid){clearSession(session);return denied()}
      if(typeof token!=='string'||!token||typeof refresh_token!=='string'||!refresh_token||expires<=Date.now())
        return unavailable()
      // Preserve the identity held by in-flight operations and the MCP bridge.
      Object.assign(session,{user,token,refreshToken:refresh_token,expires})
      residents?.renew?.(session.dir,expires)
      return success(user)
    }catch{return unavailable()}
  }
  async function stopCli(){
    const job=current?.cliTask
    if(!job)return false
    job.controller.abort()
    try{await job.result}catch{}
    return true
  }
  async function openCodeTask(session,req){
    if(!cli)return {ok:false,error:'未安装 OpenCode 调用组件。'}
    if(session.cliTask)return busy()
    const {paths,allowed,save}=session.cliPreferences??=cliPreferences(session.dir,cli)
    if(req.action==='cliPaths')return success({...paths})
    if(req.action==='cliSavePaths'){
      if(Object.keys(req).some(k=>k!=='action'&&!cliFields.includes(k)))
        return {ok:false,error:'OpenCode 配置参数无效。'}
      return success(save(req))
    }
    if(req.action==='cliPick'||req.action==='cliBrowse'){
      const {field}=req
      if(!cliFields.includes(field))return {ok:false,error:'请选择目录或程序。'}
      const selected=await cli.pick(field)
      if(current!==session||session.expires<=Date.now())return locked(session)
      if(selected){
        if(!validCliPath(selected))return {ok:false,error:'请重新选择有效的本机绝对路径。'}
        allowed[field].add(selected)
      }
      if(req.action==='cliBrowse')return success(selected||null)
      if(selected)paths[field]=selected
      return success({...paths})
    }
    // Only accept the exact program and working directory shown in this session.
    if(req.directory!==paths.directory||!paths.directory||!paths.executable||req.executable!==paths.executable)
      return {ok:false,error:'工作目录或程序已改变，请重新选择。'}
    const prompt=req.prompt
    if(req.consent!==true||typeof prompt!=='string'||!prompt.trim()||Buffer.byteLength(prompt)>32768||
        /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(prompt))
      return {ok:false,error:'请核对任务描述，移除控制字符并限制在 32 KB 内。'}
    const params={...paths,prompt}
    const job={controller:new AbortController()}
    session.cliTask=job
    const {signal}=job.controller
    try{
      if(!await cli.confirm(params)||signal.aborted)return {ok:false,error:'已取消，未启动 OpenCode。'}
      const check=await verify(session,signal)
      if(current!==session||session.expires<=Date.now())return locked(session)
      if(signal.aborted)return {ok:false,code:'CANCELLED',error:'已取消，未启动 OpenCode。'}
      if(!check.ok)return check
      const options={...params,signal}
      if(cli.progress)options.onProgress=event=>{
        if(current===session&&session.cliTask===job&&!signal.aborted&&session.expires>Date.now()&&
          ['starting','running','tool','responding'].includes(event?.phase))cli.progress({phase:event.phase})
      }
      job.result=cli.run(options)
      const result=await job.result
      if(current!==session||session.expires<=Date.now())return locked(session)
      if(signal.aborted)return {ok:false,code:'CANCELLED',error:'OpenCode 任务已中止，请核对已完成的操作。'}
      return success({text:result.text})
    }catch(e){
      if(current!==session||session.expires<=Date.now())return locked(session)
      return {ok:false,error:/^(OPENCODE_[A-Z]+|CANCELLED)$/.test(e.code)?e.code+' · '+e.message:'OpenCode 启动失败，请检查程序和工作目录。'}
    }finally{session.cliTask=null}
  }
  async function revoke(previous){
    // A logout just after waking may need fresh access solely to revoke the
    // original session. Never reattach this account or persist credentials.
    try{
      let token=previous.token
      if(previous.refreshToken&&previous.expires<=Date.now()){
        const res=await api('session/refresh',previous.refreshToken,{})
        if(!res.ok)return
        token=(await res.json()).token
      }
      if(token)await api('logout',token,{})
    }catch{} // Local logout must work offline.
  }
  async function logout() {
    loginEpoch++
    const previous = current
    clearSession(previous)
    await Promise.all([residents?.halt(),previous&&revoke(previous)])
    return success(null)
  }

  async function verify(session,signal) {
    try {
      if(current!==session)return denied()
      if(session.expires<=Date.now())return renew(session)
      const token=session.token
      const res = await api('me',token,undefined,signal)
      if (current!==session) return denied()
      if(res.status===401&&token!==session.token)return verify(session,signal)
      if(res.status===401&&session.expires<=Date.now())return renew(session)
      if (res.status===401 || res.status===403) {
        clearSession(session)
        return denied()
      }
      if (!res.ok) return unavailable()
      const {user} = await res.json()
      if (current!==session) return denied()
      if (!user?.is_active || user.uuid!==session.user.uuid) {
        clearSession(session)
        return denied()
      }
      return success(user)
    } catch { return unavailable() }
  }

  function readCheck(session){
    // Share only simultaneous /me reads. Once settled, every subsequent
    // operation checks again, including after a temporary outage.
    session.reading??=verify(session).finally(()=>{session.reading=null})
    return session.reading
  }

  async function browse(session,req){
    const list=await dispatchEngine({action:'list',includeCategories:true},session.dir)
    if(current!==session||session.expires<=Date.now())return locked(session)
    if(!list.ok)return list
    const catalog=Array.isArray(list.data)?{items:list.data}:{items:list.data.items,categories:list.data.categories}
    const {items}=catalog
    const matches=items.filter(x=>!req.kind||req.kind==='all'||x.kind===req.kind)
    const selected=matches.find(x=>x.uuid===req.uuid)
      ??matches.find(x=>x.kind==='assistant')??matches[0]
    if(!selected)return success(catalog)
    const {uuid,version}=selected
    const detail=await dispatchEngine({action:'get',uuid,version},session.dir)
    if(current!==session||session.expires<=Date.now())return locked(session)
    return success(detail.ok?{...catalog,detail:detail.data}:{...catalog,error:detail.error})
  }

  async function request(req,external) {
    if(external&&(external.session!==current||external.signal.aborted||
        !['list','get','inspect','session','llmCandidates','validate','save','run'].includes(req.action)))return denied()
    if(req?.action==='cliCancel')return success(await stopCli())
    // Keep account-local history synchronous and independent of the network,
    // the Python reader, and OpenCode. The external allow-list runs first.
    if(['chatLoad','chatSave','chatClear'].includes(req?.action)){
      if(!current)return denied()
      if(current.expires<=Date.now())return locked(current)
      const save=req.action==='chatSave'
      if(Object.keys(req).some(k=>k!=='action'&&!(save&&k==='history')))
        return {ok:false,error:'对话记录参数无效。'}
      const {chats}=current
      return success(save?chats.save(req.history):req.action==='chatClear'?chats.clear():chats.load())
    }
    // The editor only compiles the expression locally. Do not send sample
    // outputs to the reader or trigger a network check on each keystroke.
    if(req?.action==='validateRegex'){
      const session=current
      if(!session)return denied()
      if(session.expires<=Date.now())return locked(session)
      const {pattern}=req
      if(Object.keys(req).length!==2||typeof pattern!=='string'||!pattern||
          pattern.length>2048||[...pattern].length>1024)
        return {ok:false,error:'请仅提供 1 至 1024 个字符的正则表达式。'}
      const result=await dispatchEngine({action:'validateRegex',pattern},session.dir)
      return current===session&&session.expires>Date.now()?result:locked(session)
    }
    // Sleep may span the entire access lifetime, including the scheduled timer.
    // Wait only on expiry so ordinary actions and cancellation stay synchronous.
    if(current&&current.expires<=Date.now()&&
        !['login','logout','control','llmCancel'].includes(req?.action)){
      const previous=current
      const check=await renew(previous)
      if(previous!==current||!check.ok)return locked(previous)
    }
    if(residents&&['residentList','residentStop','residentStart'].includes(req?.action)){
      const session=current
      if(!session)return denied()
      if(req.action==='residentList')return success(residents.list(session.dir))
      if(req.action==='residentStop')return success(residents.stop(session.dir,req))
      const check=await verify(session)
      if(!check.ok)return check
      const read=async payload=>{
        if(current!==session)throw Error('登录状态已变化。')
        const result=await dispatchEngine(payload,session.dir)
        if(!result.ok||current!==session)throw Error('无法读取本机助手，请刷新重试。')
        return result.data
      }
      const authorize=async()=>current===session&&(await verify(session)).ok&&current===session
      return success(await residents.start(session.dir,req,read,authorize))
    }
    // Cancellation is local, including during the initial /me check.
    if(req?.action==='llmCancel'){
      if(!current)return denied()
      const active=current.generation
      if(!active||active.signal.aborted)return success(false)
      active.abort()
      return success(true)
    }
    if (req?.action==='control' && running && current && ['pause','resume','step','cancel'].includes(req.command)) {
      return control?.(req.command) ? success(null) : busy()
    }
    if (signingIn || running) return busy()
    const action = req?.action
    if (action==='login') return login(req)
    if (action==='logout') return logout()
    const session = current
    const settings=['localSettings','localSettingsSave','localSettingsPick'].includes(action)
    if(!session&&settings&&localSettings){
      if(action==='localSettingsPick')return denied()
      return success(await localSettings(req,false))
    }
    if (!session) return action==='session' ? success(null) : denied()
    if(action==='cliPaths'||cliChanges.includes(action))return openCodeTask(session,req)
    const fields = remoteFields.get(action)
    if (action==='session') {
      const check=await verify(session)
      if(current!==session||session.expires<=Date.now())return locked(session)
      return check.code==='UNAVAILABLE'&&!external ? success({...session.user,offline:true}) : check
    }
    const llm = settingsActions.has(action)||['llmPreview','llmGenerate','llmValidate','llmTest','llmAssistPreview','llmAssist'].includes(action)
    if (!external && !llm && !settings && action!=='chooseFile' && action!=='config' && action!=='admin' && !fields && !localActions.has(action)) return {ok:false,error:'拒绝请求'}
    const isRun = action==='run'
    if (isRun) running = true
    const generating = action==='llmGenerate'||action==='llmAssist'
    if(generating&&session.generation)return busy()
    if(generating)session.generation=new AbortController()
    const signal=generating?session.generation.signal:external?.signal
    const cancelRun=()=>control?.('cancel')
    try {
      // Confirm before the final session check. A dialog can remain open past expiry.
      // External runs already passed a dedicated desktop review of the exact
      // inputs and dependency list. Per-step confirmation still runs in Python.
      const approval=isRun&&!external ? await confirmRun(req,session.dir) : true
      if (!approval) return {ok:false,error:'已取消，未启动脚本。'}
      const draft = action.startsWith('draft')
      const check = draft ? success(null) : await (localReads.has(action)?readCheck(session):verify(session,signal))
      if(current!==session||session.expires<=Date.now())return locked(session)
      if(signal?.aborted)return cancelled()
      const offline = check.code==='UNAVAILABLE'
      if(external&&!check.ok)return check
      if (!check.ok && !offline) return check
      if(external&&(action==='llmCandidates'||action==='validate')){
        const result=await dispatchEngine(req,session.dir)
        return current===session?result:denied()
      }
      if (fields && offline) return {ok:false,error:'服务连接中断，暂时无法访问共享库。'}
      if(settings){
        if(!check.data?.admin||!localSettings)return {ok:false,error:'请使用在线管理员账号。'}
        const authorize=async()=>{
          const latest=await verify(session)
          return current===session&&session.expires>Date.now()&&latest.data?.admin===true
        }
        return success(await localSettings(req,true,session.dir,authorize))
      }
      if(action==='browse')return browse(session,req)
      if(action==='chooseFile'||action==='outputFile'){
        const {save,accept=[]}=req
        if(!chooseFile||typeof save!=='boolean'||!Array.isArray(accept)||accept.length>64||
            !accept.every(ext=>typeof ext==='string'&&ext.length<=32&&/^(?:\.[a-z0-9]+)+$/i.test(ext)))
          return {ok:false,error:'请检查文件类型设置。'}
        try{
          const extensions=[...new Set(accept.map(ext=>ext.slice(1).toLowerCase()))]
          const selected=action==='outputFile'?outputFile(session.dir,extensions)
            :await chooseFile({save,extensions},session.dir)
          return current===session&&session.expires>Date.now()?success(selected):locked(session)
        }catch{return {ok:false,error:'无法打开系统文件窗口，请重试或手动填入路径。'}}
      }
      if(action==='admin'||action==='config'){
        if(!check.data?.admin)return {ok:false,error:'请使用在线管理员账号。'}
        if(action==='config'){
          if(!revealConfig)return {ok:false,error:'没有配置文件。'}
          revealConfig()
          return success(null)
        }
        if(!openAdmin)return {ok:false,error:'无法打开管理后台。'}
        await openAdmin(base+'/')
        return success(null)
      }
      if(llm){
        try{
          const isCurrent=()=>current===session&&session.expires>Date.now()&&!signal?.aborted
          if(settingsActions.has(action)){
            const result=await session.ai.handle(req,isCurrent)
            return isCurrent()?success(result):locked(session)
          }
          // A cancelled generation can still finish local reads. Never forward
          // stale events, request contents or model replies to the next caller.
          const report=generating&&req.progressive===true&&onModelProgress?event=>{
            if(!isCurrent()||session.generation?.signal!==signal||!event)return
            const {phase,calls,completed,total}=event
            if(!['plan','implement','validate','assemble'].includes(phase)||
                ![calls,completed,total].every(n=>Number.isSafeInteger(n)&&n>=0)||completed>total)return
            onModelProgress({phase,calls,completed,total})
          }:undefined
          const task=require('./llm.cjs').compose(req,async payload=>{
            if(!isCurrent())throw Error('会话已结束。')
            const r=await dispatchEngine(payload,session.dir)
            if(!r.ok)throw Error(r.error)
            return r.data
          },isCurrent,session.ai.environment(),async()=>{
            signal?.throwIfAborted()
            if(offline)return []
            const r=await api('prompts',session.token,undefined,signal)
            if(!r.ok)throw Error('无法读取管理员提示词。')
            return (await r.json()).items
          },signal,report)
          const data=await waitForModel(task,signal)
          if(current!==session)return denied()
          return signal?.aborted?cancelled():success(data)
        }catch(e){
          if(current!==session)return denied()
          return signal?.aborted?cancelled():{ok:false,error:e.message}
        }
      }
      const payload = {action}
      if(categoryWrites.has(action)){
        if(typeof req.name!=='string'||!req.name.trim())return {ok:false,error:'请输入分类名称。'}
        payload.name=req.name.trim()
        if(action==='categoryDelete'){
          if(!Array.isArray(req.expected)||!req.expected.every(row=>
            typeof row?.uuid==='string'&&typeof row.version==='string'))
            return {ok:false,error:'请刷新资源列表后再删除分类。'}
          payload.expected=req.expected.map(({uuid,version})=>({uuid,version}))
        }
      }
      if(action==='resourceDelete'){
        const {uuid,version}=req
        if(typeof uuid!=='string'||!uuid.trim()||typeof version!=='string'||!version.trim())
          return {ok:false,error:'请刷新列表后重新选择要删除的资源。'}
        if(residents?.list(session.dir).some(job=>activeResidentStates.has(job.status)&&
            (job.uuid===uuid||job.step?.uuid===uuid)))
          return {ok:false,error:'该资源正在使用，请先到「长期运行助手」停止对应任务，待其完全停止后再删除。'}
        Object.assign(payload,{uuid,version})
      }
      if (fields || isRun) {
        payload.connection = {url:base,token:session.token,account:session.user.uuid,public_key:session.publicKey,offline}
        for(const field of fields||[]) payload[field]=req[field]
      }
      if (draft) {
        Object.assign(payload,{kind:req.kind,base:req.base})
        if(action==='draftPut') payload.document=req.document
      }
      if (isRun || action==='history' || action==='get' || action==='inspect') Object.assign(payload,{uuid:req.uuid,version:req.version})
      if (isRun) Object.assign(payload,{inputs:req.inputs,confirmed:true,interactive:true})
      // Only the main process can authorize the inspected local graph.
      if (isRun && approval.scope) payload.approvedHashes=approval.scope
      if (isRun && req.debug) payload.debug=req.debug
      if (isRun && req.draft) payload.draft=req.draft
      if (action==='save'||(isRun&&req.draft)){
        for(const field of ['generatedSteps','generatedWorkflows']){
          if(req[field]!==undefined)payload[field]=req[field]
        }
      }
      if (action==='save') {
        Object.assign(payload,{spec:req.spec,generated:req.generated===true})
        if (req.base&&!external) payload.base={uuid:req.base.uuid,version:req.base.version}
      }
      if(isRun&&external)signal.addEventListener('abort',cancelRun,{once:true})
      const result = await dispatchEngine(payload,session.dir)
      return current===session ? result : denied()
    } finally {
      if (isRun){
        signal?.removeEventListener('abort',cancelRun)
        running=false
      }
      if (generating) session.generation=null
    }
  }
  // Synchronous guard before verification, dialogs or network I/O. Background
  // reads remain concurrent, autosaves are serialized by the editor.
  const guarded=new Set([...catalogWrites,'login','logout','save','run','upload','download','share','delegate','control',
    'llmTest','llmSettingsTest','llmSettingsSave','llmSettingsReset','llmSettingsOpenCode',
    'draftDelete','localSettingsSave','localSettingsPick','chooseFile','admin','residentStart','residentStop',
    ...cliChanges,'cliCancel'])
  const pending=new Set()
  async function dispatch(req,external){
    const action=req?.action
    if((pending.has('localSettingsSave')&&!['llmCancel','residentStop','residentList'].includes(action))||
       (catalogWrites.includes(action)&&catalogWrites.some(write=>pending.has(write)))||
       (action==='resourceDelete'&&pending.has('residentStart'))||
       (action==='residentStart'&&pending.has('resourceDelete'))||
       (cliChanges.includes(action)&&cliChanges.some(change=>pending.has(change)))||
       (action==='localSettingsSave'&&(pending.size||current?.generation))||pending.has(action))return busy()
    const lock=guarded.has(action)
    if(lock)pending.add(action)
    try{return await request(req,external)}
    catch(e){return {ok:false,error:e instanceof Error?e.message:'本机操作失败，请重试。'}}
    finally{if(lock)pending.delete(action)}
  }
  return {request:req=>dispatch(req),logout,resume,isRunning:()=>running,cliRunning:()=>!!current?.cliTask,stopCli}
}

module.exports = {createWorkspace}
