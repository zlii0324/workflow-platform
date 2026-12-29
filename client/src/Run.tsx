import {useEffect,useRef,useState} from 'react'
import {CircleAlert,CircleCheck,Copy,FileCheck,Pause,Play,SkipForward,Square,X} from 'lucide-react'
import {pretty,ref,key,kinds,type Spec,type Meta,type Schema} from './model.ts'
import {generatedSummary,referencedGenerated,type Generated} from './generated.ts'
import {useSession,type RunEvent} from './session.tsx'
import {Inputs,validateInputs} from './Inputs.tsx'
import {outputFiles,type OutputFile} from './inputModel.ts'
import {previousNodes} from './debug.ts'
import {confirmAction} from './confirm.ts'
import './run.css'

type Mode='all'|'only'|'from'
type Command='pause'|'resume'|'step'|'cancel'
type PackageItem=Pick<Spec,'uuid'|'version'|'kind'|'name'|'dependencies'|'capabilities'> & {publisher:string;publisher_name?:string}
const state:Record<string,string>={preparing:'准备运行环境',paused:'已暂停',skipped:'已跳过',running:'运行中',waiting:'等待确认',step_success:'完成',success:'完成',cancelled:'已取消',step_failed:'失败',failed:'执行失败',timeout:'超时'}
const reasons:Record<string,string>={
  INPUT_VALIDATION_ERROR:'输入不符合参数定义',OUTPUT_VALIDATION_ERROR:'结果不符合输出定义',DEPENDENCY_MISSING:'缺少运行依赖，请核对包名、版本和获准来源',
  DEPENDENCY_CONFLICT:'依赖版本冲突，请统一各步骤声明的版本',USER_CANCELLED:'用户已取消',TIMEOUT:'运行超时',EXECUTION_ERROR:'脚本执行异常',
  CONNECTION_REFUSED:'连接被拒绝',PERMISSION_DENIED:'没有操作权限',FILE_NOT_FOUND:'找不到文件',FILE_ALREADY_EXISTS:'文件已存在，请换一个新文件名',INTEGRITY_ERROR:'完整性检查失败'
}
function ResultFile({file}:{file:OutputFile}){
  const [notice,notify]=useState('')
  const path=useRef<HTMLInputElement>(null)
  async function copy(){
    try{
      await navigator.clipboard.writeText(file.path)
      notify('已复制')
    }catch{
      path.current?.focus()
      path.current?.select()
      let copied=false
      try{copied=document.execCommand('copy')}catch{ /* The selected text is ready for manual copying. */ }
      notify(copied?'已复制':'路径已选中，请用快捷键复制')
    }
  }
  return <div className="result-file">
    <strong><FileCheck size={16}/>输出文件 · {file.field}</strong>
    <span role="status">{notice}</span>
    <input readOnly aria-label={'输出路径 '+file.field} title={file.path} value={file.path} ref={path} onFocus={e=>e.target.select()}/>
    <button type="button" onClick={copy}><Copy/>复制路径</button>
  </div>
}

function Events({events,busy}:{events:RunEvent[];busy:boolean}){
  if(!events.length)return null
  return <section className="trace">
    <h3>执行记录</h3>
    <div aria-live="polite">
      {events.map(e=><details key={JSON.stringify(e.node_path)} data-status={e.status}>
        <summary><span>{e.node_path.join(' / ')||'任务'} · {e.name}</span>
          {e.duration_ms!==undefined&&<small>{e.duration_ms} ms</small>}
          <b>{!busy&&['running','paused','waiting'].includes(e.status)?'已中止':state[e.status]??e.status}</b>
        </summary>
        {e.error_code&&<p>{reasons[e.error_code]??'执行异常'} · {e.error_code}</p>}
        {e.script_line&&<p>异常位置 · main.py 第 {e.script_line} 行</p>}
        {e.attempt!==undefined&&<small>第 {e.attempt} 次尝试</small>}
        {e.inputs!==undefined&&<><h4>输入预览</h4><code>{pretty(e.inputs)}</code></>}
        {e.outputs!==undefined&&<><h4>输出预览</h4><code>{pretty(e.outputs)}</code></>}
        {e.inputs===undefined&&e.outputs===undefined&&!e.error_code&&<small>暂无参数预览</small>}
      </details>)}
    </div>
  </section>
}

type Snapshot={id:string;at:string;events:(Omit<RunEvent,'name'>&{uuid:string;version:string;input_count?:number;output_count?:number})[]}
function History({spec}:{spec:Spec}){
  const {call}=useSession()
  const [runs,set]=useState<Snapshot[]>(),[error,fail]=useState('')
  return <details className="run-history" onToggle={e=>{
    if(e.currentTarget.open)call<Snapshot[]>('history',ref(spec)).then(set).catch(e=>fail(String(e)))
  }}>
    <summary>本机调试记录 · 最近 10 次</summary>
    <small>按当前版本查看，仅保留执行元数据，最长 30 天。</small>
    {error&&<p>{error}</p>}
    {runs?.length===0&&<p>还没有执行记录。</p>}
    {runs?.map(run=>{
      const root=run.events.find(e=>!e.node_path.length)
      return <details key={run.id}>
        <summary>{new Date(run.at).toLocaleString()} · {root?state[root.status]??root.status:'已中断'} {root?.duration_ms!==undefined&&' · '+root.duration_ms+' ms'}</summary>
        {run.events.map(e=><p key={JSON.stringify(e.node_path)} title={e.uuid}>
          {e.node_path.join(' / ')||'任务'} · v{e.version} · {state[e.status]??e.status}
          {e.duration_ms!==undefined&&' · '+e.duration_ms+' ms'} {e.error_code&&' · '+(reasons[e.error_code]??e.error_code)}
          {e.script_line&&' · 第 '+e.script_line+' 行'} {e.input_count!==undefined&&' · 输入 '+e.input_count+' 项'} {e.output_count!==undefined&&' · 输出 '+e.output_count+' 项'}
        </p>)}
      </details>
    })}
  </details>
}

export function Run({spec,local,close,draft=false,...proposed}:Generated & {spec:Spec;local:boolean;close:()=>void;draft?:boolean}){
  const {call}=useSession()
  const pending=referencedGenerated(spec.kind,spec.nodes,draft?proposed:{})
  const childrenInDraft=spec.kind==='assistant'?pending.generatedWorkflows:pending.generatedSteps
  const additions=generatedSummary(pending)
  const [busy,wait]=useState(false),[result,show]=useState<{text:string;files:OutputFile[]}>(),[error,fail]=useState('')
  const [events,setEvents]=useState<Record<string,RunEvent>>({})
  const [items,inspect]=useState<PackageItem[]>()
  const [mode,setMode]=useState<Mode>('all'),[start,select]=useState(spec.nodes?.[0]?.id??'')
  const [names,setNames]=useState<Record<string,string>>({})
  const [children,load]=useState<Record<string,Spec>>()
  const [raw,setRaw]=useState('{}'),[childRaw,setChildRaw]=useState('{}')
  const [previous,setPrevious]=useState<Record<string,string>>({})
  const [single,setSingle]=useState(false),[paused,pause]=useState(false)
  const [sending,send]=useState(false),[cancelling,cancel]=useState(false)
  const [attempted,mark]=useState(false)
  const dialog=useRef<HTMLDialogElement>(null)
  const errorBox=useRef<HTMLDivElement>(null)
  const nodes=local?spec.nodes??[]:[]
  const prior=(id:string)=>Object.hasOwn(previous,id)?previous[id]:'{}'
  const target=nodes.find(n=>n.id===start)
  const skipped=mode==='from'?previousNodes(spec,start):[]
  const selected=children?.[start]
  const history=Object.values(events)
  const preparing=history.length===1&&history[0].status==='preparing'
  useEffect(()=>{
    if(!error)return
    const field=Array.from(dialog.current?.querySelectorAll<HTMLElement>('.input-field')??[]).find(el=>{
      const name=el.dataset.field
      return name&&(error.includes('必填项 '+name)||error.includes('.'+name+' '))
    })
    if(field)field.querySelector<HTMLElement>('input,select,textarea,button')?.focus()
    else errorBox.current?.scrollIntoView?.({block:'nearest'})
  },[error])
  useEffect(()=>{
    dialog.current?.showModal()
    if(!local)call<{items:PackageItem[]}>('inspect',ref(spec)).then(data=>inspect(data.items)).catch(e=>fail(String(e)))
    return window.workflow?.onProgress?.(e=>{
      const k=JSON.stringify(e.node_path)
      setEvents(old=>({...old,[k]:{...old[k],...e,error_code:e.error_code}}))
    })
  },[])
  useEffect(()=>{
    if(mode==='all'||!target)return
    let ignore=false
    const needed=[target,...skipped]
    async function read(){
      const unique=new Map(needed.map(n=>[key(n),n]))
      const data=new Map(await Promise.all([...unique].map(async ([id,n])=>
        [id,childrenInDraft.find(s=>key(s)===id)??await call<Spec>('get',ref(n))] as const)))
      if(!ignore)load(Object.fromEntries(needed.map(n=>[n.id,data.get(key(n))!])))
    }
    read().catch(e=>{if(!ignore)fail(String(e))})
    if(!Object.keys(names).length)call<Meta[]>('list').then(rows=>setNames(Object.fromEntries([...rows,...childrenInDraft].map(m=>[key(m),m.name])))).catch(()=>{})
    return ()=>{ignore=true}
  },[mode,start])
  const taskEdited=useRef(false),nodeEdited=useRef(false),activeRun=useRef(false)
  const markNode=()=>{nodeEdited.current=true}
  async function dismiss(){
    if(busy||activeRun.current)return
    if((taskEdited.current||nodeEdited.current)&&!await confirmAction('放弃运行参数？','本次填写的参数和文件位置不会保留，已保存的资源不会改变。','放弃并关闭'))return
    close()
  }
  async function choose(next:Mode,id:string){
    if(nodeEdited.current&&!await confirmAction('切换调试范围？','将清空已经填写的节点参数和上游结果，整套入参会保留。','确认切换'))return
    nodeEdited.current=false
    setMode(next);select(id);load(undefined);setChildRaw('{}');setPrevious({});fail('')
    show(undefined);setEvents({})
  }
  function input(schema:Schema,value:string,label:string){
    try{return validateInputs(schema,value)}
    catch(e){throw Error(label+' · '+(e instanceof Error?e.message:String(e)))}
  }
  async function run(){
    if(activeRun.current)return
    activeRun.current=true
    fail('')
    try{
      const debug:Record<string,unknown>={paused:single}
      let inputs:Record<string,unknown>
      if(mode!=='all'){
        if(!selected||!children)throw Error('请先选择起始节点。')
        const child=input(selected.input_schema,childRaw,start)
        Object.assign(debug,{mode,node:start})
        if(mode==='only')inputs=child
        else{
          inputs=validateInputs(spec.input_schema,raw)
          debug.inputs=child
          debug.previous=Object.fromEntries(skipped.map(n=>[n.id,input(children[n.id].output_schema,prior(n.id),n.id+' 输出')]))
        }
      }else inputs=validateInputs(spec.input_schema,raw)
      wait(true);show(undefined);setEvents({});pause(single);cancel(false);mark(true)
      const data=await call('run',{...ref(spec),name:spec.name,inputs,debug,...(draft?{draft:spec,...pending}:{})})
      const schema=mode==='only'&&selected?selected.output_schema:spec.output_schema
      if(mode!=='only')taskEdited.current=false
      if(mode!=='all')nodeEdited.current=false
      show({text:pretty(data),files:outputFiles(schema,data)})
    }catch(e){
      const message=e instanceof Error?e.message:String(e)
      fail(message.replace(/^(DEPENDENCY_MISSING|DEPENDENCY_CONFLICT)\b/,code=>reasons[code]))
    }
    finally{activeRun.current=false;wait(false)}
  }
  async function control(command:Command){
    if(sending||cancelling)return
    if(command==='cancel'&&!await confirmAction('取消正在运行的任务？','已完成的文件写入和外部操作无法撤销。','取消运行'))return
    if(command==='resume'&&!await confirmAction('继续运行任务？','将恢复调度剩余步骤，脚本可能写入文件或调用外部服务。','继续运行'))return
    if(command==='step'&&!await confirmAction('执行下一步？','将放行一个底层步骤，可能产生文件写入或外部操作。','执行一步'))return
    if(!activeRun.current)return
    send(true);fail('')
    try{
      await call('control',{command})
      if(command==='cancel')cancel(true)
      else pause(command!=='resume')
    }catch(e){fail(e instanceof Error?e.message:String(e))}
    finally{send(false)}
  }
  return <dialog ref={dialog} aria-busy={busy||sending} className="run-dialog" onCancel={e=>{e.preventDefault();void dismiss()}}>
    <header><h2 className="grow">{spec.name}</h2><code>v{spec.version}</code><button title="关闭" disabled={busy} onClick={dismiss}><X/></button></header>
    <div className="notice"><CircleAlert/>{additions&&'此草稿引用 '+additions+'。调试不会保存版本，实际文件写入等操作仍会生效。'}脚本以当前账号权限运行，请先核对代码和依赖。{(spec.kind!=='step'||!!spec.dependencies?.length)&&'首次运行会在独立虚拟环境中安装所需依赖，后续可复用。'}</div>
    {!local&&<details open className="package-inspect"><summary>导入包 · {items?.length??'正在检查'} 个版本</summary>
      {items?.map(x=><div className="param" key={key(x)}><strong>{kinds[x.kind]} · {x.name}</strong> v{x.version}
        <span title={x.publisher}>发布者 {x.publisher_name||'未记录名称（历史版本）'}</span><span>声明能力 {x.capabilities?.join('、')||'无'}　依赖 {x.dependencies?.map(d=>d.name+'=='+d.version).join('、')||'无'}</span></div>)}
    </details>}
    {nodes.length>0&&<div className="debug-mode">
      <label>执行范围<select value={mode} disabled={busy} onChange={e=>choose(e.target.value as Mode,start)}>
        <option value="all">整套运行</option><option value="only">仅测试一个节点</option><option value="from">从指定节点继续</option>
      </select></label>
      {mode!=='all'&&<label className="grow">起始节点<select disabled={busy} value={start} onChange={e=>choose(mode,e.target.value)}>
        {nodes.map(n=><option key={n.id} value={n.id}>{n.id} · {names[key(n)]??'读取名称中…'} · v{n.version}</option>)}
      </select></label>}
    </div>}
    {mode==='from'&&<p className="debug-help">只执行起点及其下游。请填写整套入参、起点的实际输入，以及后续仍需引用的已跳过节点输出。</p>}
    {mode!=='only'&&<Inputs schema={spec.input_schema} value={raw} onEdit={()=>{taskEdited.current=true}} onChange={setRaw} disabled={busy}/>}
    {mode!=='all'&&(selected&&children?<div className="debug-fields">
      <Inputs key={start} title={start+' · '+selected.name+' 输入'} schema={selected.input_schema} value={childRaw} onEdit={markNode} onChange={setChildRaw} disabled={busy}/>
      {skipped.map(n=><Inputs key={n.id} title={n.id+' · '+children[n.id].name+' 输出'} schema={children[n.id].output_schema}
        value={prior(n.id)} onEdit={markNode} onChange={v=>setPrevious(old=>({...old,[n.id]:v}))} disabled={busy}/>)}
    </div>:!error&&<p role="status">正在读取节点参数…</p>)}
    {!busy&&<label className="single-step"><input type="checkbox" checked={single} onChange={e=>setSingle(e.target.checked)}/>单步调试<small>开始时暂停，每次放行一个步骤</small></label>}
    {result&&<><h3><CircleCheck/>运行结果</h3>
      {result.files.map(file=><ResultFile key={file.field} file={file}/>)}
      <pre>{result.text}</pre></>}
    <Events events={history} busy={busy}/>
    {error&&<div ref={errorBox} className="error" role="alert">{error}</div>}
    {attempted&&!busy&&<p className="retry-warning">已完成的操作不会回滚。再次运行前，请检查是否会重复写入数据。</p>}
    {!busy&&<History spec={spec}/>}
    <footer>
      {busy?<><span role="status" className="grow">{cancelling?'正在取消…':!history.length?'等待确认…':preparing?'正在检查并准备运行环境…':paused?'已暂停新步骤':'正在执行…'}</span>
        <button disabled={sending||cancelling||!history.length} onClick={()=>control('cancel')}><Square/>取消运行</button>
        <button disabled={sending||cancelling||!history.length} onClick={()=>control(paused?'resume':'pause')}>{paused?<><Play/>继续</>:<><Pause/>暂停</>}</button>
        {paused&&<button className="primary" disabled={sending||cancelling||!history.some(e=>e.status==='paused')} onClick={()=>control('step')}><SkipForward/>下一步</button>}
      </>:<><button onClick={dismiss}>关闭</button>
        <button className="primary" disabled={(!local&&!items)||(mode!=='all'&&!selected)} onClick={run}><Play/>{attempted?'再次运行':'继续确认'}</button></>}
    </footer>
  </dialog>
}
