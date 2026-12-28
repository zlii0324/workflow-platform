// Only the Electron main process holds the bearer token and chooses the local directory.
const path = require('node:path')
const {createHash} = require('node:crypto')
const localActions = new Set(['list','get','seed','save','run'])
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

function createWorkspace({url,home,send,confirmRun,fetchImpl=fetch}) {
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
      const {user,token} = await res.json()
      if (!user?.is_active || typeof token!=='string' || !token ||
          typeof user.uuid!=='string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(user.uuid))
        return unavailable()
      const site = createHash('sha256').update(base).digest('hex').slice(0,16)
      current = {token,user,dir:path.join(home,'accounts',site,user.uuid)}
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
    if (signingIn || running) return busy()
    const action = req?.action
    if (action==='login') return login(req)
    if (action==='logout') return logout()
    const session = current
    if (!session) return action==='session' ? success(null) : denied()
    if (action==='session') return verify(session)
    if (!localActions.has(action)) return {ok:false,error:'拒绝请求'}
    const isRun = action==='run'
    if (isRun) running = true
    try {
      // Confirm before the final session check. A dialog can remain open past expiry.
      if (isRun && !await confirmRun(req)) return {ok:false,error:'已取消，未启动脚本。'}
      const check = await verify(session)
      if (!check.ok) return check
      if (current!==session) return denied()
      const payload = {action}
      if (isRun || action==='get') Object.assign(payload,{uuid:req.uuid,version:req.version})
      if (isRun) Object.assign(payload,{inputs:req.inputs,confirmed:true,interactive:true})
      if (action==='save') payload.spec = req.spec
      const result = await send(payload,session.dir)
      return current===session ? result : denied()
    } finally { if (isRun) running = false }
  }
  return {request,logout,isRunning:()=>running}
}

module.exports = {createWorkspace}
