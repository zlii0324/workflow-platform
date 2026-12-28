import {createContext,useContext,useEffect,useRef,useState,type FormEvent,type ReactNode} from 'react'
import {ArrowRight,Eye,EyeOff,RefreshCw,Workflow} from 'lucide-react'

type User={setup?:boolean;offline?:boolean;id:string;uuid:string;login:string;display_name:string;employee_no:string|null;admin:boolean;is_active:boolean}
type Reply<T>={ok:true;data:T}|{ok:false;error:string;code?:'AUTH_REQUIRED'|'UNAVAILABLE'|'BUSY'}
declare global {
  interface Window {workflow?:{onProgress?:(callback:(event:RunEvent)=>void)=>()=>void;request<T>(req:object):Promise<Reply<T>>}}
}
export type RunEvent={name:string;node_path:string[];status:string;duration_ms?:number;script_line?:number;error_code?:string;attempt?:number;inputs?:unknown;outputs?:unknown;execution_id?:string;at?:string}
type Action='chooseFile'|'config'|'llmTest'|'history'|'admin'|'llmPreview'|'llmGenerate'|'llmValidate'|'control'|'list'|'get'|'save'|'seed'|'run'|'inspect'|'draftPut'|'draftGet'|'draftDelete'
  |'llmSettings'|'llmSettingsSave'|'llmSettingsReset'|'llmSettingsTest'
  |'preflight'|'upload'|'library'|'download'|'access'|'recipients'|'share'|'delegate'
type Session={
  user:User
  call:<T>(action:Action,args?:object)=>Promise<T>
  logout:()=>void
  running:boolean
  leaving:boolean
}
const Context=createContext<Session|null>(null)
export function useSession(){
  const value=useContext(Context)
  if(!value)throw Error('请先登录。')
  return value
}

async function request<T>(action:string,args:object={}):Promise<Reply<T>>{
  if(!window.workflow)return {ok:false,error:'请从 Electron 桌面应用打开本地工作区。'}
  try{return await window.workflow.request<T>({...args,action})}
  catch{return {ok:false,error:'无法连接桌面应用，请重新打开工作流平台。',code:'UNAVAILABLE'}}
}

function Login({message,onLogin,setup}:{setup:boolean;message:string;onLogin:(user:User)=>void}){
  const [error,setError]=useState(message),[pending,setPending]=useState(false),[show,reveal]=useState(false)
  const password=useRef<HTMLInputElement>(null)
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault()
    if(pending)return
    const login=(e.currentTarget.elements.namedItem('login') as HTMLInputElement).value.trim()
    if(!login||!password.current?.value){setError('请输入账号和密码。');return}
    if(setup&&new FormData(e.currentTarget).get('repeat')!==password.current.value){setError('两次密码输入不一致。');return}
    setPending(true);setError('');reveal(false)
    const result=await request<User>(setup?'setup':'login',{login,password:password.current.value})
    if(result.ok){onLogin(result.data);return}
    setPending(false);setError(result.error||'登录失败，请重试。')
    if(password.current){password.current.value='';password.current.focus()}
  }
  return <main className="signin">
    <form onSubmit={submit} className="signin-panel" aria-labelledby="login-heading">
      <div className="brand"><b><Workflow size={24}/></b>工作流平台</div>
      <h1 id="login-heading">{setup?'初始化本机工作区':'登录工作区'}</h1>
      <p>{setup?'首次使用，请设置本机管理员密码。登录后可在管理后台创建用户。':'请使用管理员分配的账号和密码。'}</p>
      <label>账号<input autoFocus required name="login" autoComplete="username" autoCapitalize="none" spellCheck={false}
        defaultValue={setup?'admin':''} readOnly={pending||setup} placeholder="输入账号" /></label>
      <label htmlFor="password">密码</label>
      <div className="password-input">
        <input id="password" name="password" type={show?'text':'password'} ref={password} readOnly={pending}
          required autoComplete={setup?'new-password':'current-password'} placeholder={setup?'设置 8–128 位密码':'输入密码'}/>
        <button type="button" disabled={pending} aria-label={show?'隐藏密码':'显示密码'} onClick={()=>reveal(!show)}>
          {show?<EyeOff/>:<Eye/>}
        </button>
      </div>
      {setup&&<label>确认密码<input type="password" name="repeat" autoComplete="new-password" required readOnly={pending} placeholder="再次输入密码"/></label>}
      {error&&<div className="error" role="alert">{error}</div>}
      <button className="primary" type="submit" disabled={pending}>{pending?'登录中…':setup?'创建并登录':'登录'}<ArrowRight/></button>
    </form>
  </main>
}

function Retry({error,retry,logout}:{error:string;retry:()=>void;logout?:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{dialog.current?.showModal()},[])
  return <dialog className="session-check" ref={dialog} onCancel={e=>e.preventDefault()}>
    <h2>无法验证登录状态</h2><p role="alert">{error}</p>
    <footer>{logout&&<button onClick={logout}>退出登录</button>}
      <button className="primary" onClick={retry}><RefreshCw/>重试</button></footer>
  </dialog>
}

export function SessionGate({children}:{children:ReactNode}){
  const [user,setUser]=useState<User|null>(),[message,inform]=useState(''),[blocked,block]=useState('')
  const [setup,setSetup]=useState(false)
  const [running,setRunning]=useState(false),[leaving,setLeaving]=useState(false)
  // Ignore a late reply from a previous account, including a pending session check.
  const generation=useRef(0),epoch=generation.current
  function change(next:User|null,reason=''){
    generation.current++
    setUser(next);inform(reason);block('');setLeaving(false);setRunning(false)
  }
  async function verify(){
    const r=await request<User|null>('session')
    if(epoch!==generation.current)return
    if(!r.ok){
      if(r.code==='AUTH_REQUIRED')change(null,r.error)
      else if(r.code!=='BUSY'||!user)block(r.error)
    }else if(r.data?.setup){setSetup(true);change(null)}
    else if(!r.data)change(null,user?'登录已失效，请重新登录。':'')
    else if(r.data.uuid!==user?.uuid)change(r.data)
    else {setUser(r.data);block('')}
  }
  useEffect(()=>{
    if(user===undefined){void verify();return}
    if(!user||running||leaving)return
    const timer=window.setInterval(verify,30000)
    return ()=>window.clearInterval(timer)
  },[user?.uuid,running,leaving])
  async function logout(){
    if(running||leaving)return
    setLeaving(true)
    const r=await request<null>('logout')
    if(epoch!==generation.current)return
    if(r.ok||r.code==='AUTH_REQUIRED')change(null)
    else {setLeaving(false);block(r.error)}
  }
  const call:Session['call']=async <T,>(action:Action,args?:object)=>{
    if(epoch!==generation.current||!user||leaving||blocked)throw Error('请先验证登录状态。')
    if(action==='run')setRunning(true)
    const r=await request<T>(action,args)
    if(epoch!==generation.current)throw Error('登录已失效。')
    if(action==='run')setRunning(false)
    if(!r.ok){
      if(r.code==='AUTH_REQUIRED')change(null,r.error||'登录已失效，请重新登录。')
      else if(r.code==='UNAVAILABLE')block(r.error)
      throw Error(r.error||'本地请求失败')
    }
    return r.data
  }
  if(user===null)return <Login setup={setup} message={message} onLogin={u=>{setSetup(false);change(u)}}/>
  return <>
    {user?<Context.Provider key={user.uuid} value={{user,call,running,leaving,logout}}>{children}</Context.Provider>
      :<main className="signin" role="status">正在检查登录状态…</main>}
    {blocked&&<Retry error={blocked} retry={verify} logout={user?logout:undefined}/>}
  </>
}
