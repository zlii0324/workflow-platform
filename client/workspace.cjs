// Only the Electron main process holds the bearer token and chooses the local directory.
const path = require('node:path')
const {createHash} = require('node:crypto')
const {createAiSettings} = require('./ai-settings.cjs')
const settingsActions=new Set(['llmSettings','llmSettingsOpenCode','llmSettingsSave','llmSettingsReset','llmSettingsTest'])
const localReads = new Set(['browse','history','list','get','inspect','outputFile'])
const localActions = new Set([...localReads,'seed','save','run','draftGet','draftPut','draftDelete'])
const remoteFields = new Map([
  ['preflight',['uuid','version']], ['upload',['uuid','version','selected']],
  ['library',[]], ['download',['id']], ['access',['id']], ['recipients',['id','query']],
  ['share',['id','user_ids','revoke']], ['delegate',['id','paths','revoke']]
])
const success = data => ({ok:true,data})
const denied = () => ({ok:false,code:'AUTH_REQUIRED',error:'会话已失效，请重新登录。'})
const busy = () => ({ok:false,code:'BUSY',error:'请等待当前操作完成。'})
const cancelled = () => ({ok:false,code:'CANCELLED',error:'已停止等待模型回复。已发送的请求仍可能产生费用。'})
const unavailable = () => ({ok:false,code:'UNAVAILABLE',error:'无法连接登录服务，请检查服务器和网络后重试。'})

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

function createWorkspace({url,publicKey,home,send,dispatchEngine=send,stopReader,confirmRun,control,llmEnv,onModelProgress,safeStorage,confirmHost,openAdmin,revealConfig,chooseFile,outputFile,localSettings,openMcp,residents,cli,fetchImpl=fetch}) {
  let base
  try { base = serverURL(url) } catch { /* Report configuration errors on login. */ }
  let current = null, signingIn = false, running = false

  async function api(endpoint,token,body,signal) {
    const headers = {Accept:'application/json'}
    const timeout = AbortSignal.timeout(8000)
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
    try {
      // Count the session from before the network round trip. A delayed login
      // response must not turn natural expiry into a perceived revocation.
      const expires=Date.now()+3600000
      const res = await api('login',null,{login:login.trim(),password})
      if ([400,401,403].includes(res.status)) return {ok:false,error:'账号或密码错误，或账号已停用。'}
      if (!res.ok) return unavailable()
      const {user,token,public_key} = await res.json()
      const pinned=publicKey?.trim().toLowerCase()
      if (pinned && pinned!==public_key?.toLowerCase())
        return {ok:false,error:'服务器签名公钥不匹配，请联系管理员确认 WF_PUBLIC_KEY。'}
      if (!user?.is_active || typeof token!=='string' || !token ||
          typeof user.uuid!=='string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(user.uuid))
        return unavailable()
      const site = createHash('sha256').update(base).digest('hex').slice(0,16)
      const next={token,user,publicKey:pinned||public_key,expires,dir:path.join(home,'accounts',site,user.uuid)}
      next.ai=createAiSettings({dir:next.dir,defaults:llmEnv,safeStorage,confirmHost})
      await residents?.attach(next.dir,next.expires)
      current=next
      return success(user)
    } catch { return unavailable() }
    finally { signingIn = false }
  }

  function clearSession(session,keepLocal=session?.expires<=Date.now()){
    if(session&&session===current){
      current=null
      residents?.detach(session.dir,keepLocal)
      session.cliTask?.controller.abort()
      stopMcp(session)
      session.generation?.abort()
      session.generation=null
      stopReader?.()
    }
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
    const paths=session.cliPaths??={directory:'',executable:cli.discover?.()??'opencode'}
    if(req.action==='cliPaths')return success({...paths})
    if(req.action==='cliPick'){
      if(!['directory','executable'].includes(req.field))return {ok:false,error:'请选择目录或程序。'}
      const selected=await cli.pick(req.field)
      if(current!==session||session.expires<=Date.now())return denied()
      if(selected)paths[req.field]=selected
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
    const timer=setTimeout(()=>job.controller.abort(),Math.max(0,session.expires-Date.now()))
    try{
      if(!await cli.confirm(params)||signal.aborted)return {ok:false,error:'已取消，未启动 OpenCode。'}
      const check=await verify(session,signal)
      if(current!==session||session.expires<=Date.now())return denied()
      if(signal.aborted)return {ok:false,code:'CANCELLED',error:'已取消，未启动 OpenCode。'}
      if(!check.ok)return check
      const options={...params,signal}
      if(cli.progress)options.onProgress=event=>{
        if(current===session&&session.cliTask===job&&!signal.aborted&&session.expires>Date.now()&&
          ['starting','running','tool','responding'].includes(event?.phase))cli.progress({phase:event.phase})
      }
      job.result=cli.run(options)
      const result=await job.result
      if(current!==session||session.expires<=Date.now())return denied()
      if(signal.aborted)return {ok:false,code:'CANCELLED',error:'OpenCode 任务已中止，请核对已完成的操作。'}
      return success({text:result.text})
    }catch(e){
      if(current!==session||session.expires<=Date.now())return denied()
      return {ok:false,error:/^(OPENCODE_[A-Z]+|CANCELLED)$/.test(e.code)?e.code+' · '+e.message:'OpenCode 启动失败，请检查程序和工作目录。'}
    }finally{clearTimeout(timer);session.cliTask=null}
  }
  function stopMcp(session){
    clearTimeout(session.mcpExpiry)
    session.mcp?.close()
    session.mcp=null
  }
  async function enableMcp(session){
    if(!openMcp)return {ok:false,error:'此客户端未安装 OpenCode 接入组件。'}
    if(session.mcp)return success(session.mcp.status)
    const check=await verify(session)
    if(!check.ok)return check
    if(current!==session||session.expires<=Date.now())return denied()
    const bridge=await openMcp({dir:session.dir,access:(request,signal)=>{
      if(session!==current||session.mcp!==bridge||signal.aborted)return denied()
      // Only the in-process tool handlers hold this closure. No renderer or
      // external JSON property can select the privileged dispatch route.
      return dispatch(request,{session,signal})
    }})
    if(current!==session||session.expires<=Date.now()){bridge.close();return denied()}
    session.mcp=bridge
    session.mcpExpiry=setTimeout(()=>stopMcp(session),session.expires-Date.now())
    session.mcpExpiry.unref()
    return success(bridge.status)
  }
  async function logout() {
    const previous = current
    clearSession(previous,false)
    await residents?.halt()
    if (previous) {
      // Always clear the local session even if the server is offline.
      try { await api('logout',previous.token,{}) } catch {}
    }
    return success(null)
  }

  async function verify(session,signal) {
    try {
      const res = await api('me',session.token,undefined,signal)
      if (current!==session) return denied()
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
    const list=await dispatchEngine({action:'list'},session.dir)
    if(current!==session||session.expires<=Date.now())return denied()
    if(!list.ok)return list
    const items=list.data
    const matches=items.filter(x=>!req.kind||req.kind==='all'||x.kind===req.kind)
    const selected=matches.find(x=>x.uuid===req.uuid&&x.version===req.version)
      ??matches.find(x=>x.kind==='assistant')??matches[0]
    if(!selected)return success({items})
    const {uuid,version}=selected
    const detail=await dispatchEngine({action:'get',uuid,version},session.dir)
    if(current!==session||session.expires<=Date.now())return denied()
    return success(detail.ok?{items,detail:detail.data}:{items,error:detail.error})
  }

  async function request(req,external) {
    if(external&&(external.session!==current||external.signal.aborted||
        !['list','get','inspect','session','llmCandidates','validate','save','run'].includes(req.action)))return denied()
    if(req?.action==='cliCancel')return success(await stopCli())
    if(residents&&['residentList','residentStop','residentStart'].includes(req?.action)){
      const session=current
      if(!session||session.expires<=Date.now()){clearSession(session);return denied()}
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
    if(['mcpStatus','mcpDisable','mcpDecision'].includes(req?.action)){
      if(!current||current.expires<=Date.now()){clearSession(current);return denied()}
      if(req.action==='mcpDecision'){
        if(!current.mcp?.decide(req.id,req.approved===true))return {ok:false,error:'请求已结束，请重新检查连接。'}
        return success(true)
      }
      if(req.action==='mcpDisable')stopMcp(current)
      return success(current.mcp?.status??{enabled:false})
    }
    // Cancellation is local, including during the initial /me check.
    if(req?.action==='llmCancel'){
      if(!current||current.expires<=Date.now()){clearSession(current);return denied()}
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
    if (session.expires<=Date.now()) { clearSession(session); return denied() }
    if(action==='mcpEnable')return enableMcp(session)
    if(['cliPaths','cliPick','cliRun'].includes(action))return openCodeTask(session,req)
    const fields = remoteFields.get(action)
    if (action==='session') {
      const check=await verify(session)
      if (current!==session) return denied()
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
      if (isRun && !external && !await confirmRun(req)) return {ok:false,error:'已取消，未启动脚本。'}
      const draft = action.startsWith('draft')
      const check = draft ? success(null) : await (localReads.has(action)?readCheck(session):verify(session,signal))
      if (current!==session || session.expires<=Date.now()) { clearSession(session); return denied() }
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
          return current===session&&session.expires>Date.now()?success(selected):denied()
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
            return isCurrent()?success(result):denied()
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
      if(action==='seed'&&req.demo!==undefined){
        if(!['title','quality','excel'].includes(req.demo))return {ok:false,error:'未知示例。'}
        payload.demo=req.demo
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
      if (isRun && req.debug) payload.debug=req.debug
      if (isRun && req.draft) payload.draft=req.draft
      if (action==='save'||(isRun&&req.draft)){
        for(const field of ['generatedSteps','generatedWorkflows']){
          if(req[field]!==undefined)payload[field]=req[field]
        }
      }
      if (action==='save') Object.assign(payload,{spec:req.spec,generated:req.generated===true})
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
  const guarded=new Set(['login','logout','save','seed','run','upload','download','share','delegate','control',
    'llmTest','llmSettingsTest','llmSettingsSave','llmSettingsReset','llmSettingsOpenCode',
    'draftDelete','localSettingsSave','localSettingsPick','chooseFile','admin','mcpEnable','mcpDisable','residentStart','residentStop',
    'cliPick','cliRun','cliCancel'])
  const pending=new Set()
  async function dispatch(req,external){
    const action=req?.action
    if((pending.has('localSettingsSave')&&!['llmCancel','mcpDisable','mcpDecision','residentStop','residentList'].includes(action))||
       (pending.has('mcpEnable')&&action==='mcpDisable')||(pending.has('cliPick')&&action==='cliRun')||
       (action==='localSettingsSave'&&(pending.size||current?.generation))||pending.has(action))return busy()
    const lock=guarded.has(action)
    if(lock)pending.add(action)
    try{return await request(req,external)}
    catch(e){return {ok:false,error:e instanceof Error?e.message:'本机操作失败，请重试。'}}
    finally{if(lock)pending.delete(action)}
  }
  return {request:req=>dispatch(req),logout,isRunning:()=>running,cliRunning:()=>!!current?.cliTask,stopCli}
}

module.exports = {createWorkspace}
