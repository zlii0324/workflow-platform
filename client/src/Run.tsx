import {useEffect,useRef,useState} from 'react'
import {CircleAlert,CircleCheck,Copy,FileCheck,Pause,Play,SkipForward,Square,X} from 'lucide-react'
import {pretty,ref,key,kinds,loopGroupLabel,type Spec,type Meta,type Schema} from './model.ts'
import {generatedSummary,referencedGenerated,type Generated} from './generated.ts'
import {useSession,type RunEvent} from './session.tsx'
import {Inputs,validateInputs} from './Inputs.tsx'
import {outputFiles,type OutputFile} from './inputModel.ts'
import {debugScope,loopScheduleName,loopSchedules,roundEventText,updateTrace} from './debug.ts'
import {confirmAction} from './confirm.ts'
import './run.css'

type Mode='all'|'only'|'from'
type Command='pause'|'resume'|'step'|'cancel'
type PackageItem=Pick<Spec,'uuid'|'version'|'kind'|'name'|'dependencies'|'capabilities'> & {publisher:string;publisher_name?:string}
const state:Record<string,string>={preparing:'准备运行环境',paused:'已暂停',skipped:'已跳过',running:'运行中',waiting:'等待确认',loop_wait:'本轮完成',step_success:'完成',success:'完成',cancelled:'已取消',step_failed:'失败',failed:'执行失败',timeout:'超时'}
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

function progressLabel(spec:Spec,event:Omit<RunEvent,'name'>&{name?:string},busy?:boolean){
  const node=spec.nodes?.find(n=>n.id===event.node_path[0])
  const reason=roundEventText(event,busy)
  const group=event.status==='skipped'&&!reason?undefined:node?.loop?.group
  const downstream=event.iteration&&node&&!group&&(node.loop?.count??1)===1?true:undefined
  const waiting=group&&event.status==='loop_wait'
  const label=[event.node_path.join(' / ')||'任务',group&&loopGroupLabel(group),
    group&&!waiting&&'组内',downstream&&'下游',!waiting&&event.name,
    event.iteration&&'第 '+event.iteration+' 轮'].filter(Boolean).join(' · ')
  const status=reason??(busy&&event.status==='loop_wait'?'等待下一轮':
    busy===false&&['running','paused','waiting'].includes(event.status)?'已中止':state[event.status]??event.status)
  return {label,group,downstream,status}
}

function Events({spec,events,busy}:{spec:Spec;events:RunEvent[];busy:boolean}){
  if(!events.length)return null
  return <section className="trace">
    <h3>执行记录</h3>
    <div aria-live="polite">
      {events.map(e=>{
        const {label,group,downstream,status}=progressLabel(spec,e,busy)
        return <details key={JSON.stringify(e.node_path)} data-status={e.status} data-group={group} data-downstream={downstream}
          data-no-output={e.no_output} data-condition-unmet={e.condition_unmet} data-round-ended={e.round_ended} data-loop-exited={e.loop_exited}>
          <summary><span>{label}</span>
            {e.duration_ms!==undefined&&<small>{e.duration_ms} ms</small>}
            <b>{status}</b>
          </summary>
          {e.error_code&&<p>{reasons[e.error_code]??'执行异常'} · {e.error_code}</p>}
          {e.script_line&&<p>异常位置 · main.py 第 {e.script_line} 行</p>}
          {e.attempt!==undefined&&<small>第 {e.attempt} 次尝试</small>}
          {e.inputs!==undefined&&<><h4>输入预览</h4><code>{pretty(e.inputs)}</code></>}
          {e.outputs!==undefined&&<><h4>输出预览</h4><code>{pretty(e.outputs)}</code></>}
          {e.inputs===undefined&&e.outputs===undefined&&!e.error_code&&<small>暂无参数预览</small>}
        </details>
      })}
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
    <small>仅保留执行元数据，最长 30 天。</small>
    {error&&<p>{error}</p>}
    {runs?.length===0&&<p>还没有执行记录。</p>}
    {runs?.map(run=>{
      const root=run.events.find(e=>!e.node_path.length)
      return <details key={run.id}>
        <summary>{new Date(run.at).toLocaleString()} · {root?roundEventText(root)??state[root.status]??root.status:'已中断'} {root?.duration_ms!==undefined&&' · '+root.duration_ms+' ms'}</summary>
        {run.events.map(e=>{
          const {label,group,downstream,status}=progressLabel(spec,e)
          return <p key={JSON.stringify(e.node_path)} title={e.uuid} data-status={e.status} data-group={group} data-downstream={downstream}
            data-no-output={e.no_output} data-condition-unmet={e.condition_unmet} data-round-ended={e.round_ended} data-loop-exited={e.loop_exited}>
            {label} · {status}
            {e.duration_ms!==undefined&&' · '+e.duration_ms+' ms'} {e.error_code&&' · '+(reasons[e.error_code]??e.error_code)}
            {e.script_line&&' · 第 '+e.script_line+' 行'} {e.input_count!==undefined&&' · 输入 '+e.input_count+' 项'} {e.output_count!==undefined&&' · 输出 '+e.output_count+' 项'}
          </p>
        })}
      </details>
    })}
  </details>
}

export function Run({spec,local,close,draft=false,onResidentStarted,...proposed}:Generated & {spec:Spec;local:boolean;close:()=>void;draft?:boolean;onResidentStarted?:()=>void}){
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
  const scope=mode==='from'?debugScope(spec,start):undefined
  const loops=spec.kind==='assistant'&&mode!=='only'?loopSchedules(spec,scope?.active):[]
  const hasLoopExit=mode!=='only'&&spec.nodes?.some(n=>n.exit_loop&&(!scope||scope.active.has(n.id)))
  const continuous=loops.some(n=>n.count===0)
  const background=continuous&&!draft&&mode==='all'&&!single
  const prior=(id:string)=>Object.hasOwn(previous,id)?previous[id]:'{}'
  const target=nodes.find(n=>n.id===start)
  const skipped=scope?.previous??[]
  const selected=children?.[start]
  const history=Object.values(events)
  const preparing=history.length===1&&history[0].status==='preparing'
  const outcome=history.find(e=>!e.node_path.length&&e.status==='success')
  const exiting=history.some(e=>e.status==='loop_exit')
  const waits=history.filter(e=>e.status==='loop_wait').map(e=>roundEventText(e,true)??'等待下一轮…')
  const betweenRounds=waits.length&&!history.some(e=>e.node_path.length&&['running','waiting','paused'].includes(e.status))
    ?(waits.every(text=>text===waits[0])?waits[0]:'等待下一轮…'):undefined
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
    if(!local)call<{items:PackageItem[]}>('inspect',ref(spec)).then(data=>{
      inspect(data.items)
      setNames(Object.fromEntries(data.items.map(m=>[key(m),m.name])))
    }).catch(e=>fail(String(e)))
    return window.workflow?.onProgress?.(e=>setEvents(old=>updateTrace(old,e)))
  },[])
  useEffect(()=>{
    if(local&&(loops.length||mode!=='all')&&!Object.keys(names).length){
      const lookup=draft?call<Meta[]>('list'):call<{items:PackageItem[]}>('inspect',ref(spec)).then(data=>data.items)
      lookup.then(rows=>setNames(Object.fromEntries([...rows,...childrenInDraft].map(m=>[key(m),m.name])))).catch(()=>{})
    }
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
      wait(true);show(undefined);setEvents({});pause(single);cancel(false)
      if(background){
        await call('residentStart',{...ref(spec),loop:true,inputs})
        close();onResidentStarted?.()
        return
      }
      mark(true)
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
    <header><h2 className="grow">{spec.name}</h2><button title="关闭" disabled={busy} onClick={dismiss}><X/></button></header>
    <div className="notice"><CircleAlert/>{additions&&'此草稿引用 '+additions+'。调试不会发布修改，实际文件写入等操作仍会生效。'}脚本以当前账号权限运行，请先核对代码和依赖。{(spec.kind!=='step'||!!spec.dependencies?.length)&&'首次运行会在独立虚拟环境中安装所需依赖，后续可复用。'}</div>
    {!local&&<details open className="package-inspect"><summary>导入包 · {items?.length??'正在检查'} 个资源</summary>
      {items?.map(x=><div className="param" key={key(x)}><strong>{kinds[x.kind]} · {x.name}</strong>
        <span title={x.publisher}>发布者 {x.publisher_name||'未记录名称'}</span><span>声明能力 {x.capabilities?.join('、')||'无'}　依赖 {x.dependencies?.map(d=>d.name+'=='+d.version).join('、')||'无'}</span></div>)}
    </details>}
    {(!!loops.length||hasLoopExit)&&<div className="loop-overview">
      <strong>流程循环</strong>
      {loops.map(loop=><p key={loop.nodes[0].id} data-group={loop.group}>
        {loopScheduleName(loop,names)} · {loop.count?loop.count+' 轮':background?'持续循环':'调试 1 轮'} · 间隔 {loop.interval_seconds} 秒
      </p>)}
      {loops.some(loop=>loop.group)&&<p>组内按依赖执行，整组结束后再处理组外下游。</p>}
      {hasLoopExit?<p>任一退出条件满足时，跳过尚未开始的流程。已启动的并行流程结束后，整个助手退出循环。</p>:
        background&&<p>未设置退出条件，助手将持续循环，直到手动停止。</p>}
      <p>默认跳过本轮无产出的相关下游。设置了分支条件的连线按条件执行。{loops.some(loop=>loop.count>0)&&'空轮也计入次数。'}</p>
      {spec.nodes?.some(n=>n.end_round&&(!scope||scope.active.has(n.id)))&&<p>命中「本轮结束」不会退出循环。有数据的分支仍按连线条件执行。若传递的字段全为空，即使设为「始终执行」也会跳过该分支。</p>}
      <p>写文件、发送消息等操作可能重复执行，请检查去重规则。</p>
      {background&&<p>{local?'可在「长期运行助手」中查看进度或手动停止。':'持续循环仅支持在本机创建的助手。'}</p>}
    </div>}
    {nodes.length>0&&<div className="debug-mode">
      <label>执行范围<select value={mode} disabled={busy} onChange={e=>choose(e.target.value as Mode,start)}>
        <option value="all">整套运行</option><option value="only">仅测试一个节点</option><option value="from">从指定节点继续</option>
      </select></label>
      {mode!=='all'&&<label className="grow">起始节点<select disabled={busy} value={start} onChange={e=>choose(mode,e.target.value)}>
        {nodes.map(n=><option key={n.id} value={n.id}>{n.id} · {names[key(n)]??children?.[n.id]?.name??'读取名称中…'}</option>)}
      </select></label>}
    </div>}
    {mode==='only'&&target?.exit_loop&&<p className="debug-help">本次只检查该流程是否满足退出条件，不启动持续循环。</p>}
    {mode==='from'&&<p className="debug-help">只执行起点及其下游。{target?.loop?.group&&'同组上游也会跳过。'}{target?.conditions&&'起点忽略自身分支条件。'}请填写整套入参、起点的实际输入，以及后续仍需引用的已跳过节点输出。</p>}
    {mode!=='only'&&<Inputs schema={spec.input_schema} value={raw} onEdit={()=>{taskEdited.current=true}} onChange={setRaw} disabled={busy}/>}
    {mode!=='all'&&(selected&&children?<div className="debug-fields">
      <Inputs key={start} title={start+' · '+selected.name+' 输入'} schema={selected.input_schema} value={childRaw} onEdit={markNode} onChange={setChildRaw} disabled={busy}/>
      {skipped.map(n=><Inputs key={n.id} title={n.id+' · '+children[n.id].name+' 输出'} schema={children[n.id].output_schema}
        value={prior(n.id)} onEdit={markNode} onChange={v=>setPrevious(old=>({...old,[n.id]:v}))} disabled={busy}/>)}
    </div>:!error&&<p role="status">正在读取节点参数…</p>)}
    {!busy&&<label className="single-step"><input type="checkbox" checked={single} onChange={e=>setSingle(e.target.checked)}/>单步调试<small>开始时暂停，每次放行一个步骤</small></label>}
    {result&&<><h3><CircleCheck/>运行结果</h3>
      {outcome?.loop_exited&&<p role="status">已按条件退出循环</p>}
      {outcome?.no_output?<p role="status">本轮无产出</p>:<>
        {result.files.map(file=><ResultFile key={file.field} file={file}/>)}
        <pre>{result.text}</pre>
      </>}</>}
    <Events spec={spec} events={history} busy={busy}/>
    {error&&<div ref={errorBox} className="error" role="alert">{error}</div>}
    {attempted&&!background&&!busy&&<p className="retry-warning">已完成的操作不会回滚。再次运行前，请检查是否会重复写入数据。</p>}
    {!busy&&<History spec={spec}/>}
    <footer>
      {busy&&background?<span role="status">正在启动循环…</span>:busy?<><span role="status" className="grow">{cancelling?'正在取消…':!history.length?'等待确认…':preparing?'正在检查并准备运行环境…':paused?'已暂停新步骤':exiting?'已命中退出条件，等待已启动的流程结束…':betweenRounds??'正在执行…'}</span>
        <button disabled={sending||cancelling||!history.length} onClick={()=>control('cancel')}><Square/>取消运行</button>
        <button disabled={sending||cancelling||!history.length} onClick={()=>control(paused?'resume':'pause')}>{paused?<><Play/>继续</>:<><Pause/>暂停</>}</button>
        {paused&&<button className="primary" disabled={sending||cancelling||!history.some(e=>e.status==='paused')} onClick={()=>control('step')}><SkipForward/>下一步</button>}
      </>:<><button onClick={dismiss}>关闭</button>
        <button className="primary" disabled={(!local&&(!items||background))||(mode!=='all'&&!selected)} onClick={run}><Play/>{background?'启动循环':attempted?'再次运行':'运行'}</button></>}
    </footer>
  </dialog>
}
