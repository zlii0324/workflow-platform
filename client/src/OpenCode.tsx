import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {Check,Copy,Plug,ShieldAlert,X} from 'lucide-react'
import {confirmAction} from './confirm.ts'
import type {McpReview} from './session.tsx'
import './opencode.css'

type Status={enabled:boolean;v1?:object;v2?:object;configured?:boolean;message?:string}
type Operation='mcpStatus'|'mcpEnable'|'mcpDisable'
const text=(error:unknown)=>error instanceof Error?error.message:'操作失败，请重试。'

async function request<T>(action:Operation|'mcpDecision',args?:object){
  const reply=await window.workflow?.request<T>({action,...args})
  if(!reply?.ok)throw Error(reply?.error||'无法连接本机工作流平台。')
  return reply.data
}

export function OpenCodeButton({disabled}:{disabled:boolean}){
  const [open,show]=useState(false),[enabled,mark]=useState(false)
  const [review,receive]=useState<McpReview|null>(null)
  useEffect(()=>{
    void request<Status>('mcpStatus').then(status=>mark(status.enabled)).catch(()=>mark(false))
    return window.workflow?.onMcpReview?.(receive)
  },[])
  return <>
    <button type="button" title="OpenCode 接入" aria-label="OpenCode 接入"
      aria-description={enabled?'本机已启用':undefined} disabled={disabled}
      className={enabled?'mcp-enabled':''} onClick={()=>show(true)}>
      <Plug/>OpenCode 接入{enabled&&<small title="本机已启用"/>}
    </button>
    {open&&createPortal(<Connection close={()=>show(false)} onStatus={mark}/>,document.body)}
    {review&&createPortal(<Review key={review.id} review={review}
      dismiss={()=>receive(current=>current?.id===review.id?null:current)}/>,document.body)}
  </>
}

function Connection({close,onStatus}:{close:()=>void;onStatus:(enabled:boolean)=>void}){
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
      if(action==='mcpDisable'&&!await confirmAction('停用 OpenCode 接入？',
        '本机将停止接入，重启后仍会保持停用。已完成的操作不会撤销。','确认停用'))return
      wait(action);fail('')
      const next=await request<Status>(action)
      setStatus(next);onStatus(next.enabled)
    }catch(e){fail(text(e))}
    finally{locked.current=false;wait(null)}
  }
  return <dialog ref={dialog} className="mcp-dialog" aria-label="OpenCode 接入" aria-busy={!!busy}
    onCancel={event=>{event.preventDefault();if(!busy)close()}}>
    <header>
      <h2>OpenCode 接入 · MCP</h2>
      {status&&<span role="status" className={status.enabled?'mcp-on':''}>{status.enabled?'本机已启用':'未启用'}</span>}
      <div className="grow"/>
      <button type="button" aria-label="关闭 OpenCode 接入" disabled={!!busy} onClick={close}><X/></button>
    </header>
    {!status&&busy&&<div role="status" className="skeleton">正在检查本机接入状态…</div>}
    {status&&<>
      <p>接入在本机持续生效，切换账号无需重连。登录后 OpenCode 可读取当前账号的资源说明和参数结构。保存、运行和回传结果仍需确认。</p>
      {status.message&&<div className="mcp-warning"><ShieldAlert/>{status.message}</div>}
      {status.enabled&&<Config status={status}/>}
    </>}
    {error&&<div className="error" role="alert">MCP · {error}</div>}
    <footer>
      {!status&&!busy&&<button onClick={()=>change('mcpStatus')}>重新检查</button>}
      {status?.enabled&&<button disabled={!!busy} className="mcp-disable" onClick={()=>change('mcpDisable')}>
        {busy==='mcpDisable'?'停用中…':'停用接入'}</button>}
      <div className="grow"/>
      <button disabled={!!busy} onClick={close}>关闭</button>
      {status&&!status.enabled&&<button className="primary" disabled={!!busy} onClick={()=>change('mcpEnable')}>
        {busy==='mcpEnable'?'启用中…':'启用接入'}</button>}
    </footer>
  </dialog>
}

function Config({status}:{status:Status}){
  const [version,choose]=useState<'v1'|'v2'>(status.v1?'v1':'v2')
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
        {(['v1','v2'] as const).map(v=><button key={v} type="button" disabled={!status[v]||copy==='busy'}
          aria-pressed={version===v} onClick={()=>{choose(v);state('idle')}}>OpenCode {v.toUpperCase()}</button>)}
      </div>
      <button type="button" disabled={!snippet||copy==='busy'} aria-busy={copy==='busy'} onClick={copyConfig}>
        {copy==='done'?<Check/>:<Copy/>}{copy==='done'?'已复制':copy==='busy'?'正在复制…':'复制配置'}
      </button>
    </div>
    <textarea readOnly ref={area} spellCheck={false} aria-label="OpenCode MCP 配置" value={snippet??''}/>
    {copy==='manual'&&<p role="alert">剪贴板不可用，请用系统复制快捷键复制已选配置。</p>}
    {version==='v1'&&status.configured?
      <p className="mcp-ready"><Check/>已配置 OpenCode V1。打开 OpenCode 即可使用，已打开时请重启一次。</p>:
      <p>将上方配置合并到 <code>opencode.json</code>，保留已有模型和其他 MCP 服务，重启 OpenCode 后生效。</p>}
    <p>可运行 <code>opencode mcp list</code> 检查连接。</p>
  </>
}

const labels={save:'保存到本机',run:'确认运行',output:'发送结果'}
function Review({review,dismiss}:{review:McpReview;dismiss:()=>void}){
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
      await request('mcpDecision',{id:review.id,approved})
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
