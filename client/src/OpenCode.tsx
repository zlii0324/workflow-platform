import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {Check,Copy,Plug,ShieldAlert,X} from 'lucide-react'
import {confirmAction} from './confirm.ts'
import {useSession,type McpReview} from './session.tsx'
import './opencode.css'

type Status={enabled:boolean;v1?:object;v2?:object}
type Operation='mcpStatus'|'mcpEnable'|'mcpDisable'
const text=(error:unknown)=>error instanceof Error?error.message:'操作失败，请重试。'

export function OpenCodeButton({disabled}:{disabled:boolean}){
  const [open,show]=useState(false),[enabled,mark]=useState(false)
  const [review,receive]=useState<McpReview|null>(null)
  useEffect(()=>window.workflow?.onMcpReview?.(receive),[])
  return <>
    <button type="button" title="OpenCode 接入" aria-label="OpenCode 接入"
      aria-description={enabled?'本次会话已启用':undefined} disabled={disabled}
      className={enabled?'mcp-enabled':''} onClick={()=>show(true)}>
      <Plug/>OpenCode 接入{enabled&&<small title="本次会话已启用"/>}
    </button>
    {open&&createPortal(<Connection close={()=>show(false)} onStatus={mark}/>,document.body)}
    {review&&createPortal(<Review key={review.id} review={review}
      dismiss={()=>receive(current=>current?.id===review.id?null:current)}/>,document.body)}
  </>
}

function Connection({close,onStatus}:{close:()=>void;onStatus:(enabled:boolean)=>void}){
  const {call,user}=useSession()
  const dialog=useRef<HTMLDialogElement>(null),locked=useRef(false)
  const [status,setStatus]=useState<Status>()
  const [busy,wait]=useState<Operation|null>('mcpStatus'),[error,fail]=useState('')
  useEffect(()=>{
    dialog.current?.showModal()
    void change('mcpStatus')
  },[])
  async function change(action:Operation){
    if(locked.current)return
    locked.current=true
    try{
      if(action==='mcpEnable'&&!await confirmAction('允许 OpenCode 访问本机工作区？',
        '本次登录期间，接入的客户端可读取资源名称、说明及参数结构，这些信息可能发往其模型。保存资源、运行助手和发送运行结果仍需分别确认。仅在信任本机客户端及其模型服务时启用。',
        '确认启用'))return
      if(action==='mcpDisable'&&!await confirmAction('停用 OpenCode 接入？',
        '当前连接将断开，后续请求将被拒绝。停用不会撤销已完成的操作。','确认停用'))return
      wait(action);fail('')
      const next=await call<Status>(action)
      setStatus(next);onStatus(next.enabled)
    }catch(e){fail(text(e))}
    finally{locked.current=false;wait(null)}
  }
  return <dialog ref={dialog} className="mcp-dialog" aria-label="OpenCode 接入" aria-busy={!!busy}
    onCancel={event=>{event.preventDefault();if(!busy)close()}}>
    <header>
      <h2>OpenCode 接入 · MCP</h2>
      {status&&<span role="status" className={status.enabled?'mcp-on':''}>{status.enabled?'本次会话已启用':'未启用'}</span>}
      <div className="grow"/>
      <button type="button" aria-label="关闭 OpenCode 接入" disabled={!!busy} onClick={close}><X/></button>
    </header>
    {!status&&busy&&<div role="status" className="skeleton">正在检查本机接入状态…</div>}
    {status&&<>
      <p>在同一台电脑上，让 OpenCode 调用已有助手，或用它的模型创建步骤、流程和助手。无需另配模型密钥。</p>
      {user.offline&&<p role="alert">登录服务暂时离线。请恢复连接并验证账号后再启用或调用工具。</p>}
      {status.enabled?<Config status={status}/>:<>
        <div className="mcp-warning">
          <ShieldAlert/><div>启用后，客户端可读取当前账号的资源名称、说明和参数结构。请先核对 OpenCode 使用的模型服务。</div>
        </div>
        <p>每次保存、运行和回传结果都需在这里确认。退出登录后接入失效。</p>
      </>}
    </>}
    {error&&<div className="error" role="alert">MCP · {error}</div>}
    <footer>
      {!status&&!busy&&<button onClick={()=>change('mcpStatus')}>重新检查</button>}
      {status?.enabled&&<button disabled={!!busy} className="mcp-disable" onClick={()=>change('mcpDisable')}>
        {busy==='mcpDisable'?'停用中…':'停用接入'}</button>}
      <div className="grow"/>
      <button disabled={!!busy} onClick={close}>关闭</button>
      {status&&!status.enabled&&<button className="primary" disabled={!!busy||user.offline} onClick={()=>change('mcpEnable')}>
        {busy==='mcpEnable'?'启用中…':'启用本次会话'}</button>}
    </footer>
  </dialog>
}

function Config({status}:{status:Status}){
  const [version,choose]=useState<'v1'|'v2'>(status.v2?'v2':'v1')
  const [copy,state]=useState<'idle'|'busy'|'done'|'manual'>('idle')
  const area=useRef<HTMLTextAreaElement>(null)
  const snippet=JSON.stringify(status[version],null,2)
  async function copyConfig(){
    if(copy==='busy')return
    state('busy')
    try{await navigator.clipboard.writeText(snippet);state('done')}
    catch{area.current?.focus();area.current?.select();state('manual')}
  }
  return <>
    <div className="mcp-controls">
      <div role="group" aria-label="OpenCode 版本">
        {(['v2','v1'] as const).map(v=><button key={v} type="button" disabled={!status[v]||copy==='busy'}
          aria-pressed={version===v} onClick={()=>{choose(v);state('idle')}}>OpenCode {v.toUpperCase()}</button>)}
      </div>
      <button type="button" disabled={!snippet||copy==='busy'} aria-busy={copy==='busy'} onClick={copyConfig}>
        {copy==='done'?<Check/>:<Copy/>}{copy==='done'?'已复制':copy==='busy'?'正在复制…':'复制配置'}
      </button>
    </div>
    <textarea readOnly ref={area} spellCheck={false} aria-label="OpenCode MCP 配置" value={snippet??''}/>
    {copy==='manual'&&<p role="alert">剪贴板不可用，请用系统复制快捷键复制已选配置。</p>}
    <ol>
      <li>按安装版本，将上方配置合并到 <code>opencode.json</code>，保留原有模型和其他 MCP 服务。</li>
      <li>重启 OpenCode，运行 <code>opencode mcp list</code> 检查连接。重新登录工作流平台后，需再次启用并重连。</li>
    </ol>
  </>
}

const labels={save:'保存到本机',run:'确认运行',output:'发送结果'}
function Review({review,dismiss}:{review:McpReview;dismiss:()=>void}){
  const {call}=useSession()
  const dialog=useRef<HTMLDialogElement>(null),locked=useRef(false)
  const reject=useRef<HTMLButtonElement>(null)
  const [ready,allow]=useState(false),[checked,check]=useState(false)
  const [pending,wait]=useState(false),[error,fail]=useState('')
  const label=labels[review.action]
  useEffect(()=>{
    const modal=dialog.current!
    modal.showModal()
    reject.current?.focus({preventScroll:true})
    const timer=window.setTimeout(()=>allow(true),300)
    return ()=>{window.clearTimeout(timer);modal.close()}
  },[])
  async function decide(approved:boolean){
    if(locked.current||approved&&(!ready||!checked))return
    locked.current=true;wait(true);fail('')
    try{
      await call('mcpDecision',{id:review.id,approved})
      dismiss()
    }catch(e){
      fail(text(e));check(false);locked.current=false;wait(false)
    }
  }
  return <dialog ref={dialog} role="alertdialog" aria-labelledby="mcp-title" aria-describedby="mcp-note"
    className="mcp-dialog mcp-review" aria-busy={pending}
    onCancel={event=>{event.preventDefault();void decide(false)}}>
    <header><h2 id="mcp-title">OpenCode · {review.title}</h2></header>
    <div id="mcp-note" className="mcp-warning"><ShieldAlert/>{review.detail}</div>
    <pre dir="ltr" tabIndex={0} aria-label="核对本次请求内容">{review.content}</pre>
    {error&&<div className="error" role="alert">{error}</div>}
    <footer>
      <label className="grow"><input type="checkbox" disabled={pending} checked={checked}
        onChange={event=>check(event.target.checked)}/>我已核对本次请求内容</label>
      <button ref={reject} disabled={pending} onClick={()=>decide(false)}>拒绝</button>
      <button className="primary" disabled={!ready||!checked||pending}
        onClick={event=>{if(event.detail<2)void decide(true)}}>{pending?'处理中…':label}</button>
    </footer>
  </dialog>
}
