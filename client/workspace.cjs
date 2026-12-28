// Only the Electron main process holds the bearer token and chooses the local directory.
const path = require('node:path')
const {createHash} = require('node:crypto')
const {createAiSettings} = require('./ai-settings.cjs')
const settingsActions=new Set(['llmSettings','llmSettingsSave','llmSettingsReset','llmSettingsTest'])
const localActions = new Set(['history','list','get','seed','save','run','inspect','draftGet','draftPut','draftDelete'])
const remoteFields = new Map([
  ['preflight',['uuid','version']], ['upload',['uuid','version','selected']],
  ['library',[]], ['download',['id']], ['access',['id']], ['recipients',['id','query']],
  ['share',['id','user_ids','revoke']], ['delegate',['id','paths','revoke']]
])
const success = data => ({ok:true,data})
const denied = () => ({ok:false,code:'AUTH_REQUIRED',error:'会话已失效，请重新登录。'})
const busy = () => ({ok:false,code:'BUSY',error:'请等待当前操作完成。'})
const unavailable = () => ({ok:false,code:'UNAVAILABLE',error:'无法连接登录服务，请检查服务器和网络后重试。'})

function serverURL(value) {
  const url = new URL(value)
  const loopback = ['127.0.0.1','localhost','[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol==='https:' || (url.protocol==='http:' && loopback))) {
    throw Error('登录服务须使用 HTTPS 或本机回环地址。')
  }
  return url.href.replace(/\/+$/, '')
}

function createWorkspace({url,publicKey,home,send,confirmRun,control,llmEnv,safeStorage,confirmHost,openAdmin,revealConfig,chooseFile,fetchImpl=fetch}) {
  let base
  try { base = serverURL(url) } catch { /* Report configuration errors on login. */ }
  let current = null, signingIn = false, running = false

  async function api(endpoint,token,body) {
    const headers = {Accept:'application/json'}
    if (token) headers.Authorization = 'Bearer '+token
    if (body) headers['Content-Type'] = 'application/json'
    return fetchImpl(base+'/api/'+endpoint,{
      method:body?'POST':'GET', headers, body:JSON.stringify(body),
      redirect:'error', signal:AbortSignal.timeout(8000)
    })
  }

  async function login({login,password}) {
    if (!base) return {ok:false,error:'请将 WF_URL 配置为 HTTPS 或本机回环地址。'}
    if (typeof login!=='string' || !login.trim() || typeof password!=='string' || !password)
      return {ok:false,error:'请填写账号和密码。'}
    if (current) return {ok:false,error:'请先退出当前账号。'}
    signingIn = true
    try {
      const res = await api('login',null,{login:login.trim(),password})
      if ([400,401,403].includes(res.status)) return {ok:false,error:'账号或密码错误，或账号已停用。'}
      if (!res.ok) return unavailable()
      const {user,token,public_key} = await res.json()
      if (publicKey && publicKey!==public_key)
        return {ok:false,error:'服务器签名公钥不匹配，请联系管理员确认 WF_PUBLIC_KEY。'}
      if (!user?.is_active || typeof token!=='string' || !token ||
          typeof user.uuid!=='string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(user.uuid))
        return unavailable()
      const site = createHash('sha256').update(base).digest('hex').slice(0,16)
      current = {token,user,publicKey:publicKey||public_key,expires:Date.now()+3600000,dir:path.join(home,'accounts',site,user.uuid)}
      current.ai=createAiSettings({dir:current.dir,defaults:llmEnv,safeStorage,confirmHost})
      return success(user)
    } catch { return unavailable() }
    finally { signingIn = false }
  }

  async function logout() {
    const previous = current
    current = null
    if (previous) {
      // Always clear the local session even if the server is offline.
      try { await api('logout',previous.token,{}) } catch {}
    }
    return success(null)
  }

  async function verify(session) {
    try {
      const res = await api('me',session.token)
      if (current!==session) return denied()
      if (res.status===401 || res.status===403) {
        current = null
        return denied()
      }
      if (!res.ok) return unavailable()
      const {user} = await res.json()
      if (current!==session) return denied()
      if (!user?.is_active || user.uuid!==session.user.uuid) {
        current = null
        return denied()
      }
      return success(user)
    } catch { return unavailable() }
  }

  async function request(req) {
    if (req?.action==='control' && running && current && ['pause','resume','step','cancel'].includes(req.command)) {
      return control?.(req.command) ? success(null) : busy()
    }
    if (signingIn || running) return busy()
    const action = req?.action
    if (action==='login') return login(req)
    if (action==='logout') return logout()
    const session = current
    if (!session) return action==='session' ? success(null) : denied()
    if (session.expires<=Date.now()) { current=null; return denied() }
    const fields = remoteFields.get(action)
    if (action==='session') {
      const check=await verify(session)
      if (current!==session) return denied()
      return check.code==='UNAVAILABLE' ? success({...session.user,offline:true}) : check
    }
    const llm = settingsActions.has(action)||['llmPreview','llmGenerate','llmValidate','llmTest'].includes(action)
    if (!llm && action!=='chooseFile' && action!=='config' && action!=='admin' && !fields && !localActions.has(action)) return {ok:false,error:'拒绝请求'}
    const isRun = action==='run'
    if (isRun) running = true
    try {
      // Confirm before the final session check. A dialog can remain open past expiry.
      if (isRun && !await confirmRun(req)) return {ok:false,error:'已取消，未启动脚本。'}
      const draft = action.startsWith('draft')
      const check = draft ? success(null) : await verify(session)
      if (current!==session || session.expires<=Date.now()) return denied()
      const offline = check.code==='UNAVAILABLE'
      if (!check.ok && !offline) return check
      if (fields && offline) return {ok:false,error:'服务连接中断，暂时无法访问共享库。'}
      if(action==='chooseFile'){
        const {save,accept=[]}=req
        if(!chooseFile||typeof save!=='boolean'||!Array.isArray(accept)||accept.length>64||
            !accept.every(ext=>typeof ext==='string'&&ext.length<=32&&/^(?:\.[a-z0-9]+)+$/i.test(ext)))
          return {ok:false,error:'请检查文件类型设置。'}
        try{
          const selected=await chooseFile({save,extensions:[...new Set(accept.map(ext=>ext.slice(1).toLowerCase()))]})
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
          const isCurrent=()=>current===session&&session.expires>Date.now()
          if(settingsActions.has(action)){
            const result=await session.ai.handle(req,isCurrent)
            return isCurrent()?success(result):denied()
          }
          const data=await require('./llm.cjs').compose(req,async payload=>{
            const r=await send(payload,session.dir)
            if(!r.ok)throw Error(r.error)
            return r.data
          },isCurrent,session.ai.environment(),async()=>{
            if(offline)return []
            const r=await api('prompts',session.token)
            if(!r.ok)throw Error('无法读取管理员提示词。')
            return (await r.json()).items
          })
          return current===session?success(data):denied()
        }catch(e){return {ok:false,error:e.message}}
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
      if (action==='save') Object.assign(payload,{spec:req.spec,generated:req.generated===true})
      const result = await send(payload,session.dir)
      return current===session ? result : denied()
    } finally { if (isRun) running = false }
  }
  return {request,logout,isRunning:()=>running}
}

module.exports = {createWorkspace}
