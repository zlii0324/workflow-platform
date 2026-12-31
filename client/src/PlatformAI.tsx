import {useEffect,useLayoutEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {Bot,ArrowRight,ArrowUp,Play,Square,X,PanelLeftOpen,Settings2} from 'lucide-react'
import {RequiredMark} from './RequiredMark.tsx'
import {useSession} from './session.tsx'
import {isLocal,key,ref,type Kind,type Meta,type Spec} from './model.ts'
import {confirmAction} from './confirm.ts'
import {Run} from './Run.tsx'
import {LocalSettingsDialog} from './LocalSettings.tsx'
import {ChatFeed,ChatSidebar,ContextMenu,actions} from './ChatPanel.tsx'
import {useChats,errorText} from './useChats.ts'
import {contextFor,type Chat,type Mode,type Paths,type Turn} from './chatHistory.ts'
import './platform-ai.css'

type Props={disabled:boolean;onCreate:(kind:Kind,prompt:string)=>void;onResidents:()=>void}
type Busy=''|'loading'|'confirming'|'chat'|'cli'
const phases={starting:'正在检查 OpenCode 版本',running:'正在等待 OpenCode 回复',tool:'OpenCode 正在调用工具',responding:'正在接收 OpenCode 回复'}
const tabs=['reply','opencode','run','assistant','workflow','step'] as const
const tips={
  step:'描述这一步要接收什么输入、如何处理、返回什么结果。',
  workflow:'按顺序说明要串联的步骤，以及每一步传递的数据。',
  assistant:'描述需要哪些流程，以及它们的并行、循环和汇合方式。'
}
export function PlatformAI({disabled,onCreate,onResidents}:Props){
  const {call,user}=useSession()
  const modal=useRef<HTMLDialogElement>(null),field=useRef<HTMLTextAreaElement>(null)
  const guard=useRef(false)
  const [visible,show]=useState(false),[historyOpen,expand]=useState(true)
  const [mode,switchMode]=useState<Mode>('reply')
  const [phase,advance]=useState('等待 OpenCode 授权')
  const [busy,wait]=useState<Busy>(''),[error,fail]=useState(''),[stopping,stop]=useState(false)
  const [rows,list]=useState<Meta[]>([]),[query,search]=useState(''),[selection,select]=useState('')
  const [run,showRun]=useState<{spec:Spec;local:boolean}>()
  const [paths,choose]=useState<Paths>(),[settings,configure]=useState(false)
  const book=useChats()
  const ai=mode==='reply',cli=mode==='opencode',talk=ai||cli
  const chat=book.current(cli?'opencode':'reply')
  const draftKey=talk?chat.id:mode
  const text=book.drafts[draftKey]??''
  const locked=!!busy||disabled
  const submitting=busy==='chat'||busy==='cli'
  const ctx=contextFor(chat,text,paths)
  const needsSetup=cli&&(!paths?.executable||!paths.directory)
  const matching=rows.filter(row=>(row.name+' '+row.description).toLowerCase().includes(query.trim().toLowerCase()))
  const selected=matching.find(r=>key(r)===selection)
  const status=stopping?'正在停止…':cli?phase:'正在思考'
  const tooLong=talk?ctx.tooLong:text.trim().length>4000

  useEffect(()=>window.workflow?.onCliProgress?.(value=>advance(phases[value])),[])
  useEffect(()=>{if(!busy&&visible&&!run&&!settings)field.current?.focus()},[mode,busy,run,settings,visible,chat.id])
  useLayoutEffect(()=>{
    const box=field.current
    if(!box)return
    box.style.height='auto'
    box.style.height=box.scrollHeight+'px'
  },[text,mode,visible,submitting,historyOpen])
  function write(value:string){book.write(draftKey,value);fail('')}
  function insert(value:string){
    write(text.trim()?text+'\n'+value:value)
    field.current?.focus()
  }
  function close(){if(!guard.current&&!run&&!settings)modal.current?.close()}
  async function once(task:()=>Promise<void>){
    if(guard.current||disabled)return
    guard.current=true;fail('');wait('loading')
    try{await task()}catch(e){fail(errorText(e))}
    finally{wait('');guard.current=false;stop(false)}
  }
  async function readPaths(){choose(await call<Paths>('cliPaths'))}
  function open(){
    modal.current?.showModal();show(true)
    void once(async()=>{await book.load();if(cli)await readPaths()})
  }
  function fresh(){
    if(locked)return
    book.fresh(chat.mode)
    switchMode(chat.mode);fail('')
    field.current?.focus()
  }
  function pick(c:Chat){
    if(locked)return
    book.select(c);change(c.mode)
  }
  function change(next:Mode,suggestion?:Turn){
    if(guard.current)return
    if(next==='resident'){close();onResidents();return}
    switchMode(next);fail('')
    if(suggestion){
      // Do not mix a model handoff into an existing project conversation.
      if(next==='opencode')book.fresh('opencode',suggestion.text)
      if(next==='assistant'||next==='workflow'||next==='step'){
        const questions=chat.turns.slice(-Math.max(1,ctx.history.length)).map(t=>t.text)
        book.write(next,questions.join('\n'))
      }
    }
    if(next==='run')void once(async()=>{
      list([]);select('');search(suggestion?.query||'')
      const assistants=(await call<Meta[]>('list')).filter(r=>r.kind==='assistant'&&r.status==='ready')
      list(assistants)
      const exact=assistants.filter(a=>a.name===suggestion?.query)
      if(exact.length===1)select(key(exact[0]))
    })
    if(next==='opencode')void once(readPaths)
  }
  async function send(){
    const prompt=text.trim()
    if(!prompt||locked||tooLong)return
    if(mode==='step'||mode==='workflow'||mode==='assistant'){
      close();onCreate(mode,prompt);return
    }
    if(!talk||needsSetup||ctx.mismatch)return
    await once(async()=>{
      let turn:Turn
      if(cli){
        wait('confirming')
        const info='将发送本次任务'+(ctx.history.length?'和最近 '+ctx.history.length+' 轮问答':'')+
          '。OpenCode 使用自己的模型和权限，可能操作文件或应用。请继续在系统窗口核对程序和目录。\n\n'+ctx.task
        if(!await confirmAction('准备交给 OpenCode CLI？',info,'核对任务'))return
        advance('等待 OpenCode 授权');wait('cli')
        const result=await call<{text:string}>('cliRun',{...paths,prompt:ctx.task,consent:true})
        turn={text:prompt,reply:result.text,action:'reply',query:'',at:Date.now()}
      }else{
        const payload={turns:[prompt],history:ctx.history}
        const {endpoint,model,digest}=await call<{endpoint:string;model:string;digest:string}>('llmAssistPreview',payload)
        wait('confirming')
        const preview=['本次提问\n'+prompt,...ctx.history.map((t,i)=>
          '历史问答 '+(i+1)+'\n我\n'+t.text+'\n\n平台 AI\n'+t.reply)]
        if(!await confirmAction('发送给 '+model+'？','将向 '+endpoint+' 发送本次提问'+
          (ctx.history.length?'和最近 '+ctx.history.length+' 轮问答':'')+'，可能产生费用。\n\n'+preview.join('\n\n'),'确认发送'))return
        wait('chat')
        const answer=await call<Pick<Turn,'reply'|'action'|'query'>>('llmAssist',{...payload,consent:true,digest})
        turn={...answer,text:prompt,at:Date.now()}
      }
      write('')
      wait('loading')
      await book.update({...chat,turns:[...chat.turns,turn],project:cli?paths:undefined},true)
    })
  }
  async function cancel(){
    if(stopping)return
    stop(true)
    try{await call(cli?'cliCancel':'llmCancel')}
    catch(e){fail(errorText(e));stop(false)}
  }
  function runSelected(){
    if(!selected)return
    void once(async()=>{
      const spec=await call<Spec>('get',ref(selected))
      if(spec.kind!=='assistant'||key(spec)!==key(selected))throw Error('助手已变化，请重新选择。')
      showRun({spec,local:isLocal(selected)})
    })
  }
  const sendLabel=ai?'发送':cli?'核对并执行':'进入 AI 生成'
  const create=mode==='step'||mode==='assistant'||mode==='workflow'?mode:undefined
  return <>
    <button className="platform-link" title="平台 AI" aria-label="平台 AI" disabled={disabled}
      onClick={open}><Bot/><span className="grow">平台 AI</span></button>
    {createPortal(<dialog ref={modal} aria-label="平台 AI" className="platform-ai" aria-busy={!!busy}
      onCancel={e=>{e.preventDefault();close()}} onClose={()=>show(false)}>
      {visible&&<>
        {historyOpen&&<ChatSidebar book={book} locked={locked} active={talk?chat.id:undefined} once={once}
          pick={pick} fresh={fresh} collapse={()=>expand(false)} name={user.display_name||user.login}/>}
        <div className="chat-main">
          <div className="chat-heading">
            {!historyOpen&&<button className="chat-icon" title="展开对话列表" aria-label="展开对话列表" onClick={()=>expand(true)}><PanelLeftOpen/></button>}
            <div className="platform-tools" role="group" aria-label="选择操作">
              {tabs.map(m=>{
                const [label,Icon]=actions[m]
                return <button key={m} disabled={locked} aria-pressed={mode===m} onClick={()=>change(m)}><Icon/>{label}</button>
              })}
            </div>
            <button className="chat-icon" aria-label="收起平台 AI" title="收起平台 AI" disabled={!!busy} onClick={close}><X/></button>
          </div>
          {book.warning&&<div role="alert" className="chat-warning">{book.warning}</div>}
          {talk&&<ChatFeed key={chat.id} chat={chat} locked={locked} text={text} pending={submitting}
            status={status} write={insert} change={change}/>}
          {mode==='run'&&<div className="platform-fields">
            <h3><Play/>运行助手</h3>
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
            <button className="primary" disabled={locked||!selected} onClick={runSelected}><Play/>填写运行参数</button>
          </div>}
          {create&&<div className="platform-fields">
            <h3>{actions[create][0]}</h3><p>{tips[create]}</p><p>需求会带入 AI 生成窗口，发送前可检查内容和范围。</p>
          </div>}
          {error&&<div role="alert" className="chat-warning"><span className="grow">{error}</span>
            {mode==='run'&&<button disabled={locked} onClick={()=>change('run')}>重新读取</button>}
            <button className="chat-icon" title="关闭提示" aria-label="关闭提示" onClick={()=>fail('')}><X/></button></div>}
          {mode!=='run'&&<div className="compose-area">
            <div className="chat-composer">
              <textarea ref={field} rows={2} disabled={locked} value={submitting?'':text} onChange={e=>write(e.target.value)}
                aria-label={ai?'任务或补充说明':cli?'交给 OpenCode 的任务':'生成需求'}
                placeholder={submitting?'正在等待回复…':cli?'描述要交给 OpenCode 的任务…':ai?'输入问题，或描述你想完成的任务…':'描述目标、输入和预期结果…'}
                onKeyDown={e=>{
                  if(e.key!=='Enter'||e.shiftKey||e.nativeEvent.isComposing||e.keyCode===229)return
                  e.preventDefault()
                  if(!e.repeat)void send()
                }}/>
              <div className="compose-tools">
                {talk&&<ContextMenu key={chat.id} chat={chat} count={ctx.history.length} trimmed={ctx.trimmed}
                  locked={locked} update={c=>once(()=>book.update(c))}/>}
                <div className="grow"/>
                {tooLong&&<small role="alert">{cli?'最多 32 KB':'最多 4000 字'}</small>}
                {submitting?<button className="primary" disabled={stopping} onClick={cancel}><Square/>停止</button>:
                  needsSetup?<button className="primary" disabled={locked} onClick={()=>configure(true)}><Settings2/>前往本机配置</button>:
                  cli&&ctx.mismatch?<button className="primary" disabled={locked} onClick={fresh}>新建项目对话</button>:
                  <button className={'primary send-message'+(ai?' arrow-only':'')} aria-label={sendLabel} title={sendLabel}
                    disabled={locked||!text.trim()||tooLong} onClick={send}>
                    {ai?<ArrowUp/>:<>{sendLabel}<ArrowRight/></>}
                  </button>}
              </div>
            </div>
            <div className="compose-hints">
              <span>{needsSetup?'请先在本机配置中选择 OpenCode 程序和工作目录。':
                cli&&ctx.mismatch?'项目已切换。新建对话或在本机配置中切回原项目。':
                cli?'请核实实际执行结果，停止不会撤销已有操作。':talk&&ctx.trimmed?'已按长度限制缩短本次上下文。':'请勿输入密码、密钥或个人信息。'}</span>
              <span>Enter {create?'继续':'发送'} · Shift + Enter 换行</span>
            </div>
          </div>}
        </div>
      </>}
      {run&&<Run {...run} close={()=>showRun(undefined)} onResidentStarted={()=>{modal.current?.close();onResidents()}}/>}
      {settings&&<LocalSettingsDialog cliOnly close={()=>configure(false)} onApplied={()=>void once(readPaths)}/>}
    </dialog>,document.body)}
  </>
}
