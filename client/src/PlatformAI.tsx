import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {Bot,ArrowRight,Code2,Layers3,Workflow,Play,Terminal,Square,X,Send,FolderOpen,Activity} from 'lucide-react'
import {RequiredMark} from './RequiredMark.tsx'
import {useSession} from './session.tsx'
import {isLocal,key,ref,type Kind,type Meta,type Spec} from './model.ts'
import {confirmAction} from './confirm.ts'
import {Run} from './Run.tsx'
import './platform-ai.css'

const actions={
  reply:['智能对话',Bot],run:['运行助手',Play],assistant:['创建助手',Layers3],
  workflow:['创建流程',Workflow],step:['创建步骤',Code2],opencode:['OpenCode CLI',Terminal],
  resident:['长期运行助手',Activity]
} as const
type Mode=keyof typeof actions
type Turn={text:string;reply:string;action:Mode;query:string}
type Paths={directory:string;executable:string}
type Props={disabled:boolean;onCreate:(kind:Kind,prompt:string)=>void;onResidents:()=>void}
type Busy=''|'loading'|'confirming'|'chat'|'cli'
const message=(error:unknown)=>error instanceof Error?error.message:'请求失败，请重试。'
const phases={starting:'正在检查 OpenCode 版本',running:'正在等待 OpenCode 回复',tool:'OpenCode 正在调用工具',responding:'正在接收 OpenCode 回复'}
export function PlatformAI({disabled,onCreate,onResidents}:Props){
  const {call,user}=useSession()
  const modal=useRef<HTMLDialogElement>(null),field=useRef<HTMLTextAreaElement>(null),thread=useRef<HTMLDivElement>(null)
  const guard=useRef(false)
  const [mode,switchMode]=useState<Mode>('reply')
  const [drafts,setDrafts]=useState<Partial<Record<Mode,string>>>({}),[turns,setTurns]=useState<Turn[]>([])
  const [phase,advance]=useState('等待 OpenCode 授权')
  const text=drafts[mode]??''
  function write(value:string,target=mode){
    setDrafts(previous=>({...previous,[target]:value}))
    if(target==='opencode')report('')
  }
  const [busy,wait]=useState<Busy>(''),[error,fail]=useState(''),[stopping,stop]=useState(false)
  const [rows,list]=useState<Meta[]>([]),[query,search]=useState(''),[selection,select]=useState('')
  const [run,showRun]=useState<{spec:Spec;local:boolean}>()
  const [paths,choose]=useState<Paths>(),[output,report]=useState('')
  const last=turns.at(-1)
  const matching=rows.filter(row=>(row.name+' '+row.description).toLowerCase().includes(query.trim().toLowerCase()))
  const selected=matching.find(r=>key(r)===selection)
  const ai=mode==='reply',cli=mode==='opencode'
  const locked=!!busy||disabled
  useEffect(()=>window.workflow?.onCliProgress?.(value=>advance(phases[value])),[])
  useEffect(()=>{if(thread.current)thread.current.scrollTop=thread.current.scrollHeight},[turns,mode,output])
  useEffect(()=>{if(!busy&&modal.current?.open&&!run)field.current?.focus()},[mode,busy,run])
  function close(){if(!guard.current&&!run)modal.current?.close()}
  async function once(task:()=>Promise<void>){
    if(guard.current||disabled)return
    guard.current=true;fail('');wait('loading')
    try{await task()}catch(e){fail(message(e))}
    finally{wait('');guard.current=false;stop(false)}
  }
  function change(next:Mode,suggestion?:Turn){
    if(guard.current)return
    if(next==='resident'){close();onResidents();return}
    switchMode(next);fail('')
    // The CLI receives only a user-authored task. Keep its input isolated
    // from model replies, earlier requests and all other drafting modes.
    if(suggestion&&next!=='run')write(next==='opencode'?suggestion.text:turns.map(t=>t.text).join('\n'),next)
    if(next==='run')void once(async()=>{
      list([]);select('');search(suggestion?.query||'')
      const assistants=(await call<Meta[]>('list')).filter(r=>r.kind==='assistant'&&r.status==='ready')
      list(assistants)
      const exact=assistants.filter(a=>a.name===suggestion?.query)
      if(exact.length===1)select(key(exact[0]))
    })
    if(next==='opencode')void once(async()=>choose(await call<Paths>('cliPaths')))
  }
  async function reset(){
    if(!await confirmAction('开始新对话？','清除本面板内的任务、对话和回复。已保存的资源、已执行的操作和 OpenCode 自身记录不受影响。','清除并新建'))return
    setTurns([]);setDrafts({});report('');fail('');switchMode('reply')
  }
  async function send(){
    const prompt=text.trim()
    if(!prompt||locked)return
    if(mode==='step'||mode==='workflow'||mode==='assistant'){
      if(prompt.length>4000){fail('生成需求最多 4000 字，请缩短后继续。');return}
      close();onCreate(mode,prompt);return
    }
    if(cli&&paths?.directory&&paths.executable){
      await once(async()=>{
        wait('confirming')
        if(!await confirmAction('准备交给 OpenCode CLI？','仅传递输入框内的任务。OpenCode 使用自己的模型、项目配置和权限，可能修改文件或操作应用。请在系统窗口再次核对。','核对任务'))return
        report('');advance('等待 OpenCode 授权');wait('cli')
        const result=await call<{text:string}>('cliRun',{...paths,prompt,consent:true})
        report(result.text)
      })
    }else if(ai)await once(async()=>{
      const instructions=[...turns.map(t=>t.text),prompt]
      const {endpoint,model,digest}=await call<{endpoint:string;model:string;digest:string}>('llmAssistPreview',{turns:instructions})
      wait('confirming')
      if(!await confirmAction('发送给 '+model+'？','将向 '+endpoint+' 发送以下 '+instructions.length+' 条需求，可能产生费用。不会附加资源库、运行结果或 OpenCode 回复。\n\n'+instructions.join('\n\n'),'确认发送'))return
      wait('chat')
      const answer=await call<Omit<Turn,'text'>>('llmAssist',{turns:instructions,consent:true,digest})
      setTurns([...turns,{...answer,text:prompt}]);write('')
    })
  }
  async function cancel(){
    if(stopping)return
    stop(true)
    try{await call(cli?'cliCancel':'llmCancel')}
    catch(e){fail(message(e));stop(false)}
  }
  function pick(field:'executable'|'directory'){
    void once(async()=>{choose(await call<Paths>('cliPick',{field}));report('')})
  }
  function runSelected(){
    if(!selected)return
    void once(async()=>{
      const spec=await call<Spec>('get',ref(selected))
      if(spec.kind!=='assistant'||key(spec)!==key(selected))throw Error('助手已变化，请重新选择。')
      showRun({spec,local:isLocal(selected)})
    })
  }
  const submitting=busy==='chat'||busy==='cli'
  return <>
    <button className="platform-link" title="平台 AI" aria-label="平台 AI" disabled={disabled}
      onClick={()=>{modal.current?.showModal();field.current?.focus()}}><Bot/><span className="grow">平台 AI</span></button>
    {createPortal(<dialog ref={modal} aria-label="平台 AI" className="platform-ai" aria-busy={!!busy}
      onCancel={e=>{e.preventDefault();close()}}>
      <header><h2><Bot/>平台 AI</h2><small className="grow">当前账号 · {user.display_name||user.login}</small>
        <button disabled={locked||!(turns.length||Object.values(drafts).some(Boolean)||output)} onClick={reset}>新对话</button>
        <button aria-label="收起平台 AI" disabled={!!busy} onClick={close}><X/></button></header>
      <div className="platform-tools" role="group" aria-label="选择操作">
        {(Object.keys(actions) as Mode[]).filter(m=>m!=='resident').map(m=>{
          const [label,Icon]=actions[m]
          return <button key={m} disabled={locked} aria-pressed={mode===m} onClick={()=>change(m)}><Icon/>{label}</button>
        })}
      </div>
      {ai&&<div className="platform-thread" ref={thread} role="log" aria-label="本次对话">
        {!last&&<><h3>描述任务，或直接选择上方操作</h3>
          <p>例如“帮我运行订单对账助手”或“创建助手，每隔 10 秒检查新邮件并分析本轮内容”。需要操作本机应用时，可交给 OpenCode CLI。</p>
          <p>平台 AI 会建议下一步。执行、生成和调用外部工具都需你确认。</p></>}
        {turns.map((turn,index)=><div key={index}>
          <p><strong>我</strong>{turn.text}</p><p><strong>平台 AI</strong>{turn.reply}</p>
        </div>)}
        {last&&last.action!=='reply'&&<button disabled={locked||!!text.trim()} onClick={()=>change(last.action,last)}>
          {actions[last.action][0]}<ArrowRight/></button>}
      </div>}
      {mode==='run'?<div className="platform-fields">
        {busy==='loading'?<div className="skeleton" role="status">正在读取本地助手…</div>:
          !rows.length&&!error?<p>本地还没有可运行的助手。请创建助手，或在共享库下载后重试。</p>:<>
            <label>搜索助手<input type="search" value={query} disabled={locked} placeholder="名称或说明"
              onChange={e=>{search(e.target.value);select('')}}/></label>
            {matching.length?<label>选择助手<RequiredMark/><select disabled={locked} value={selection} onChange={e=>select(e.target.value)}>
              <option value="">请选择要运行的助手</option>
              {matching.map(r=><option key={key(r)} value={key(r)}>{r.name} · {isLocal(r)?'本机':'导入'}</option>)}
            </select></label>:<p>找不到匹配的助手。<button onClick={()=>search('')}>清空搜索</button></p>}
            {selected&&<p>{selected.description}</p>}
          </>}
      </div>:<>
        {cli&&<div className="platform-fields">
          <p className="platform-warning">OpenCode 使用自己的模型和工具。工作目录不限制访问范围，请核对项目配置和任务内容。操作应用需已配置对应工具及系统权限。</p>
          <div><span>程序<RequiredMark/></span><code>{paths?.executable||(paths?'未发现 OpenCode，请选择已安装的程序':'正在查找程序…')}</code><button disabled={locked} onClick={()=>pick('executable')}>选择程序</button></div>
          <div><span>工作目录<RequiredMark/></span><code>{paths?.directory||'请选择可信的本机目录'}</code><button disabled={locked} onClick={()=>pick('directory')}><FolderOpen/>选择目录</button></div>
          {output&&<section role="status"><strong>OpenCode 回复 · 请核实实际结果</strong><pre>{output}</pre></section>}
        </div>}
        {!cli&&!ai&&<p>需求将带入 AI 生成窗口，可在发送前检查范围、调整方案并确认保存。已有草稿会在编辑器中恢复。</p>}
        <label>{ai?'任务或补充说明':cli?'交给 OpenCode 的任务':'生成需求'}{!ai&&<RequiredMark/>}
          <textarea ref={field} rows={4} disabled={locked} value={text} onChange={e=>write(e.target.value)}
            placeholder={cli?'描述要操作的应用、目标和边界，请勿输入密码或密钥':'描述目标、输入与预期结果，请勿输入凭据或个人信息'}
            onKeyDown={e=>{
              if(e.key!=='Enter'||e.shiftKey||e.nativeEvent.isComposing||e.keyCode===229)return
              e.preventDefault()
              if(!e.repeat)void send()
            }}/>
        </label>
      </>}
      {error&&<div role="alert" className="error"><span className="grow">{error}</span>
        {mode==='run'&&<button disabled={locked} onClick={()=>change('run')}>重新读取</button>}</div>}
      <footer>
        <small className="grow" role="status">{submitting?(stopping?'正在停止…':cli?phase+'，停止不会撤销已完成的操作。':'正在等待平台 AI 回复…'):
          busy?'正在核对…':mode==='run'?'运行参数和结果保留在本机。':ai?'Enter 发送 · Shift+Enter 换行 · 最多 8 轮，共 4000 字':cli?'只传递上方任务，不附加对话记录。':'Enter 继续 · Shift+Enter 换行'}</small>
        {submitting?<button disabled={stopping} onClick={cancel}><Square/>停止</button>:
          mode==='run'?<button className="primary" disabled={locked||!selected} onClick={runSelected}><Play/>填写运行参数</button>:
            <button className="primary" disabled={locked||!text.trim()||(cli&&(!paths?.directory||!paths.executable))} onClick={send}>
              {ai?<Send/>:<ArrowRight/>}{ai?'发送':cli?'核对并执行':'进入 AI 生成'}</button>}
      </footer>
      {run&&<Run {...run} close={()=>showRun(undefined)} onResidentStarted={()=>{modal.current?.close();onResidents()}}/>}
    </dialog>,document.body)}
  </>
}
