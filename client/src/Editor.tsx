import {useEffect,useRef,useState,useImperativeHandle,type RefObject} from 'react'
import {FileSpreadsheet,Play,Save,SquareTerminal,X} from 'lucide-react'
import {RequiredMark} from './RequiredMark.tsx'
import {categoryName,categoryOptions} from './categories.ts'
import {ref,kinds,nextPatch,pretty,parseObject,type Spec,type Kind,type Meta} from './model.ts'
import {generatedSummary,referencedGenerated,refreshDraftReferences,type Generated} from './generated.ts'
import type {Card} from './graph.ts'
import {useSession} from './session.tsx'
import {Composer,GeneratedResources} from './Composer.tsx'
import {confirmAction} from './confirm.ts'
import {Run} from './Run.tsx'
import {Canvas} from './Canvas.tsx'
import {excelStep} from './excel.ts'

const template='def execute(inputs: dict, context: dict) -> dict:\n    text = inputs["text"].strip()\n    return {"text": text}'
const schema=(description:string)=>({type:'object',properties:{text:{type:'string',description}},required:['text'],additionalProperties:false})
const abilities={file_read:'读取文件',file_write:'写入文件',file_delete:'删除文件',network:'网络',clipboard:'剪贴板',desktop_control:'桌面控制',subprocess:'子进程',database:'数据库'}
type Props={aiPrompt?:string;initialCategory?:string;categories?:string[];beforeLeave:RefObject<null|(()=>Promise<boolean>)>;kind:Kind;base?:Spec;library:Meta[];done:(m:Meta)=>void;cancel:()=>void}
type Settings={platforms?:string[];category?:string;tags?:string[];idempotent?:boolean;max_retries?:number;retry_interval_seconds?:number}
function initial(base?:Spec & Settings,initialCategory?:string){
  return {uuid:base?.uuid??crypto.randomUUID(),name:base?.name??'',description:base?.description??'',scenes:base?.scenarios.join('\n')??'',
    category:categoryName(base?base.category:initialCategory),tags:base?.tags?.join('，')??'',changelog:'',
    input:pretty(base?.input_schema??schema('输入文本')),output:pretty(base?.output_schema??schema('处理后的文本')),
    code:base?.code??template,timeout:base?.timeout_seconds??60,confirm:!!base?.confirm_required,
    platforms:base?.platforms??['windows','macos'],abilities:base?.capabilities??[],
    deps:base?.dependencies?.map(d=>d.name+'=='+d.version).join('\n')??'',
    idempotent:base?.idempotent??false,retries:base?.max_retries??0,interval:base?.retry_interval_seconds??3}
}
type Draft=ReturnType<typeof initial> & Generated & {graph?:Card[];generated?:boolean}
type Stored={document:Draft;updated_at:string}
function slot({kind,base}:Props){return {kind,base:base?ref(base):undefined}}
export function Editor(props:Props){
  const {call}=useSession()
  const [prompt,setPrompt]=useState(props.aiPrompt)
  const [stored,setStored]=useState<Stored|null>(),[error,fail]=useState('')
  function load(){
    fail('')
    call<Stored|null>('draftGet',slot(props)).then(setStored).catch(e=>fail(String(e)))
  }
  useEffect(load,[])
  if(stored===undefined)return <main>
    {error?<div role="alert" className="error">草稿读取失败 · DRAFT_READ · {error} <button onClick={load}>重试</button></div>:
      <div className="draft-loading" role="status" aria-label="正在读取草稿"><div/><div/><div/></div>}
    <button onClick={props.cancel}>返回</button></main>
  return <DocumentEditor key={stored?.updated_at??'new'} {...props} aiPrompt={prompt} consumed={()=>setPrompt(undefined)} stored={stored} discard={()=>setStored(null)}/>
}
function DocumentEditor(props:Props & {stored:Stored|null;discard:()=>void;consumed:()=>void}){
  const {kind,base,library,done,cancel,stored,discard}=props
  const {call}=useSession()
  const version=base?nextPatch(base,library):'1.0.0'
  const [doc,update]=useState<Draft>(()=>{
    if(!stored)return initial(base,props.initialCategory)
    const draft=refreshDraftReferences(stored.document,library)
    return {...draft,category:categoryName(draft.category)}
  })
  const categories=categoryOptions(library,props.categories)
  const counted=kind==='assistant'&&[...(base?.nodes??[]),...(stored?.document.graph??[])].some(n=>n.loop&&n.loop.count!==0)
  const [error,fail]=useState(''),[busy,setBusy]=useState(false),[note,notify]=useState(
    !stored?'':doc.graph===stored.document.graph?'已恢复本机草稿':'草稿已关联最新资源，请核对映射')
  const [revision,remount]=useState(0)
  const [test,setTest]=useState<Spec>()
  const locked=useRef(false),root=useRef<HTMLElement>(null)
  const [invalid,mark]=useState('')
  const pending=referencedGenerated(kind,doc.graph,doc)
  async function once(action:()=>Promise<void>){
    if(busy||locked.current)return
    locked.current=true
    try{await action()}finally{locked.current=false}
  }
  function focusField(name:string,message:string){
    const field=root.current?.querySelector<HTMLElement>('[name="'+name+'"]')
    const settings=field?.closest('details')
    if(settings)settings.open=true
    mark(name)
    fail(message)
    requestAnimationFrame(()=>field?.focus())
  }
  function required(name:keyof Draft,title:string){
    return {
      name,required:true,'aria-invalid':invalid===name,'aria-describedby':invalid===name?'editor-error':undefined,
      onBlur:()=>{if(note&&!String(doc[name]).trim()){mark(name);fail('请填写'+title+'。')}}
    }
  }
  const canvas=useRef<{compile:()=>Promise<object>}>(null)
  const latest=useRef(doc), queue=useRef(Promise.resolve()), timer=useRef<number|undefined>(undefined)
  function persist(){
    window.clearTimeout(timer.current)
    const document=latest.current
    const saved=document.generatedWorkflows||document.generatedSteps
      ?{...document,...referencedGenerated(kind,document.graph,document)}:document
    const task=queue.current.catch(()=>{}).then(()=>call<void>('draftPut',{...slot(props),document:saved}))
    queue.current=task
    task.then(()=>{if(document===latest.current)notify('草稿已保存到本机')},e=>notify('草稿保存失败 · '+String(e)))
    return task
  }
  function change(patch:Partial<Draft>){
    if(invalid&&Object.hasOwn(patch,invalid)){mark('');fail('')}
    latest.current={...latest.current,...patch}
    update(latest.current);notify('正在编辑')
    window.clearTimeout(timer.current)
    timer.current=window.setTimeout(persist,1200)
  }
  useEffect(()=>()=>window.clearTimeout(timer.current),[])
  async function applyExcelTemplate(){
    if(!await confirmAction('应用 Excel 整理模板？','当前步骤草稿将被完整替换，已保存的版本保持不变。','替换草稿'))return
    change({...initial({...excelStep,uuid:doc.uuid,version}),category:doc.category,generated:false})
    fail('')
  }
  async function clear(){
    if(!await confirmAction('丢弃当前草稿？','本机草稿和其中未保存的流程、步骤将被删除，已保存版本会保留。','丢弃草稿'))return
    setBusy(true);window.clearTimeout(timer.current)
    try{
      await queue.current.catch(()=>{})
      await call('draftDelete',slot(props))
      if(stored)discard()
      else cancel()
    }catch(e){fail(String(e));setBusy(false)}
  }
  useImperativeHandle(props.beforeLeave,()=>async()=>{
    if(busy||test||locked.current)return false
    if(!note||note==='已恢复本机草稿'||note==='草稿已保存到本机')return true
    if(!await confirmAction('离开当前编辑器？','将先把修改保存到本机草稿，之后可继续编辑。','保存草稿并离开'))return false
    setBusy(true)
    try{await persist();return true}
    catch(e){fail('草稿保存失败，已留在编辑页。'+String(e));setBusy(false);return false}
  })
  async function exit(){
    if(note==='正在编辑'&&!await confirmAction('离开当前编辑器？','将先保存本机草稿，之后可以继续编辑。','保存草稿并返回'))return
    setBusy(true)
    try{if(note)await persist();cancel()}
    catch(e){fail(String(e));setBusy(false)}
  }
  async function save(debug=false){
    const checks:[keyof Draft,string][]=[['name','名称'],['description','功能描述'],['scenes','使用场景']]
    if(kind==='step')checks.push(['code','Python 脚本'],['input','输入 JSON Schema'],['output','输出 JSON Schema'])
    for(const [field,title] of checks){
      if(!String(doc[field]).trim())return focusField(field,'请填写'+title+'。')
    }
    if(Array.from(doc.category.trim()).length>256)return focusField('category','分类最多 256 个字符。')
    if(doc.category.trim()==='general')return focusField('category','general 是旧版的空分类标识，请换个名称或留空。')
    if(doc.name.trim()===doc.description.trim())return focusField('description','请说明具体用途和处理结果，避免与名称完全相同。')
    if(kind==='step'){
      for(const field of ['input','output'] as const){
        try{parseObject(doc[field])}
        catch{return focusField(field,'请填写有效的'+(field==='input'?'输入':'输出')+' JSON 对象，检查括号和引号。')}
      }
      if(!Number.isInteger(doc.timeout)||doc.timeout<1||doc.timeout>3600)return focusField('timeout','请填写 1 至 3600 之间的整数秒数。')
      if(doc.deps.split(/\r?\n/).some(s=>s.trim()&&!/^[A-Za-z0-9][A-Za-z0-9._-]*\s*==\s*\d[A-Za-z0-9._+!-]*$/.test(s.trim())))return focusField('deps','请逐行填写包名和精确版本，例如 openpyxl==3.1.5。')
    }
    const additions=generatedSummary(pending,true)
    const changingLoop=counted&&(doc.graph??base?.nodes)?.some(n=>n.loop)
    if(!debug&&(base||additions||changingLoop)&&!await confirmAction('保存'+kinds[kind]+'？','将保存「'+doc.name.trim()+'」。'+
      (changingLoop?'新版不再按次数停止。循环会持续到手动停止或满足退出条件。':'')+
      (base?'本机将更新引用此资源的兼容编排，并删除不再使用的旧版。':'')+
      (additions?'同时保存 '+additions+'。请确认已核对编排、代码和权限。':''),'保存'))return
    setBusy(true);fail('')
    try{
      if(kind!=='step'&&!canvas.current)throw Error('画布尚未就绪。')
      if(kind==='step'&&!doc.platforms.length)throw Error('至少选择一个支持系统。')
      const content=kind==='step'?{
        timeout_seconds:doc.timeout,confirm_required:doc.confirm,capabilities:doc.abilities,platforms:doc.platforms,
        idempotent:doc.idempotent,max_retries:doc.idempotent?doc.retries:0,retry_interval_seconds:doc.interval,
        dependencies:doc.deps.split(/\r?\n/).map(x=>x.trim()).filter(Boolean).map(d=>{
          const parts=d.split('==')
          if(parts.length!==2||parts.some(part=>!part.trim()))throw Error('请逐行填写包名和精确版本，例如 openpyxl==3.1.5。')
          return {name:parts[0].trim(),version:parts[1].trim()}
        }),code:doc.code,input_schema:parseObject(doc.input),output_schema:parseObject(doc.output)
      }:await canvas.current!.compile()
      const spec={...base,...content,uuid:base?.uuid??doc.uuid,kind,version,name:doc.name.trim(),description:doc.description.trim(),
        category:doc.category.trim()||undefined,tags:Array.from(new Set(doc.tags.split(/[,，]/).map(t=>t.trim()).filter(Boolean))),
        changelog:doc.changelog.trim()||(base?'基于 '+base.version+' 修订':'初始版本'),
        scenarios:doc.scenes.split('\n').map(x=>x.trim()).filter(Boolean)}
      window.clearTimeout(timer.current)
      await queue.current.catch(()=>{})
      if(debug){
        if(note)await persist()
        setTest(spec as Spec);setBusy(false);return
      }
      const saved=await call<Meta>('save',{spec,...(base?{base:ref(base)}:{}),generated:doc.generated===true,...pending})
      // Editing consumes the previous resource and its draft in one transaction.
      if(!base){
        try{await call('draftDelete',slot(props))}catch{window.alert('已保存，草稿清理失败。')}
      }
      done(saved)
    }catch(e){fail(String(e));setBusy(false)}
  }
  function toggle(key:'abilities'|'platforms',item:string){
    const list=doc[key]
    change({[key]:list.includes(item)?list.filter(x=>x!==item):[...list,item]})
  }
  async function setConfirmation(enabled:boolean){
    if(enabled||await confirmAction('取消关键步骤标记？','逐步确认时，此步骤可能不再单独询问。请先核对脚本、权限及写入范围。','取消标记'))change({confirm:enabled})
  }
  async function setRetryable(enabled:boolean){
    if(!enabled||await confirmAction('允许此步骤重试？','请先确认重复运行不会重复写入或提交业务数据。开启后可设置连接被拒绝时的重试次数。','允许重试'))change({idempotent:enabled})
  }
  return <section ref={root} aria-busy={busy} className={'editor studio '+(kind==='step'?'script-editor':'graph-editor')}>
    <header><h2>{base?'编辑':'新建'}{kinds[kind]}</h2>
      <small className="grow" role="status">{note}</small>
      {!base&&kind==='step'&&<button disabled={busy} onClick={()=>once(applyExcelTemplate)} title="读取 .xlsx，整理首张表并另存为新文件"><FileSpreadsheet/>Excel 模板</button>}
      {!busy&&<Composer initialPrompt={props.aiPrompt} consumed={props.consumed} kind={kind} base={base} draft={doc} onApply={patch=>{
        if(base){
          patch.changelog=doc.changelog.trim()||'基于 '+base.version+' 的 AI 辅助修订'
        }
        change({...patch,generated:true});remount(n=>n+1)
        fail('');mark('')
      }}/>}
      <button disabled={busy} onClick={()=>once(()=>save(true))}><Play/>调试</button>
      {note&&<button disabled={busy} onClick={()=>once(clear)}>丢弃草稿</button>}
      <button disabled={busy} onClick={()=>once(exit)}><X/>返回</button>
      <button className="primary" disabled={busy} onClick={()=>once(save)}><Save/>{busy?'处理中…':'保存'}</button>
    </header>
    {error&&<div className="error" role="alert" id="editor-error">{error}</div>}
    {counted&&<div className="notice">原编排包含按次数执行的循环。编辑时已改为持续循环，请核对退出条件。保存后才会更新助手。</div>}
    <div inert={busy}>
      <div className="meta-fields resource-fields">
        <label>名称<RequiredMark/><input autoFocus {...required('name','名称')} value={doc.name} placeholder={kinds[kind]+'名称'} onChange={e=>change({name:e.target.value})}/></label>
        <label>功能描述<RequiredMark/><input {...required('description','功能描述')} value={doc.description} placeholder="说明用途和处理结果" onChange={e=>change({description:e.target.value})}/></label>
        <label>使用场景<RequiredMark/><textarea {...required('scenes','使用场景')} rows={1} value={doc.scenes} placeholder="每行一个场景" onChange={e=>change({scenes:e.target.value})}/></label>
        <label>分类<input name="category" list="resource-categories" autoComplete="off"
          aria-invalid={invalid==='category'} aria-describedby={invalid==='category'?'editor-error':undefined}
          value={doc.category} placeholder={categories.length?'选择或输入分类（选填）':'输入分类（选填）'}
          onChange={e=>change({category:e.target.value})}/>
          <datalist id="resource-categories">{categories.map(name=><option key={name} value={name}/>)}</datalist>
        </label>
      </div>
      <details className="settings">
        <summary>标签与变更说明{kind==='step'?' · 运行设置与依赖':''}</summary>
        <div className="meta-fields secondary-fields">
          <label>标签<input value={doc.tags} placeholder="逗号分隔" onChange={e=>change({tags:e.target.value})}/></label>
          <label>变更说明<input value={doc.changelog} onChange={e=>change({changelog:e.target.value})}/></label>
        </div>
        {kind==='step'&&<>
          <div className="options">{['windows','macos'].map(os=><label key={os}><input type="checkbox" checked={doc.platforms.includes(os)} onChange={()=>toggle('platforms',os)}/>{os==='windows'?'Windows':'macOS'}</label>)}
          <label title="选择「逐步确认关键操作」时单独询问"><input type="checkbox" checked={doc.confirm} onChange={e=>{const enabled=e.target.checked;void once(()=>setConfirmation(enabled))}}/>标记为关键步骤</label>
          <label><input type="checkbox" checked={doc.idempotent} onChange={e=>{const enabled=e.target.checked;void once(()=>setRetryable(enabled))}}/>可安全重复执行</label></div>
          <div className="meta-fields">
            <label>超时（秒）<RequiredMark/><input {...required('timeout','超时时间')} type="number" min={1} max={3600} value={doc.timeout} onChange={e=>change({timeout:Number(e.target.value)})}/></label>
            <label>连接被拒绝时重试次数<input type="number" disabled={!doc.idempotent} min={0} value={doc.idempotent?doc.retries:0} onChange={e=>change({retries:Number(e.target.value)})}/></label>
            <label>重试间隔（秒）<input type="number" min={0} disabled={!doc.idempotent} value={doc.interval} onChange={e=>change({interval:Number(e.target.value)})}/></label>
          </div>
          <div className="options">能力声明{Object.entries(abilities).map(([id,name])=><label key={id}><input type="checkbox" checked={doc.abilities.includes(id)} onChange={()=>toggle('abilities',id)}/>{name}</label>)}</div>
          <label>依赖包（每行一个，包名==精确版本）<textarea name="deps" aria-invalid={invalid==='deps'} rows={2} placeholder="openpyxl==3.1.5" value={doc.deps} onChange={e=>change({deps:e.target.value})}/></label>
          <p>首次运行时，客户端从获准的 Wheel 目录或内网源自动安装依赖。后续运行会复用匹配的虚拟环境。</p>
        </>}
      </details>
      {kind==='step'?<>
        <div className="sheet"><h3><SquareTerminal/><span>Python 脚本<RequiredMark/></span></h3><textarea {...required('code','Python 脚本')} className="code source-code" spellCheck={false} aria-label="代码" value={doc.code} onChange={e=>change({code:e.target.value})}/></div>
        <p className="file-hint">文件路径使用 string 类型。选择已有文件或返回生成的文件用 <code>"format": "file"</code>，选择另存位置用 <code>"format": "save-file"</code>。</p>
        <div className="columns">
          <label className="sheet">输入 JSON Schema<RequiredMark/><textarea {...required('input','输入结构')} className="code" spellCheck={false} value={doc.input} onChange={e=>change({input:e.target.value})}/></label>
          <label className="sheet">输出 JSON Schema<RequiredMark/><textarea {...required('output','输出结构')} className="code" spellCheck={false} value={doc.output} onChange={e=>change({output:e.target.value})}/></label>
        </div>
      </>:<>
        <GeneratedResources target={kind} generated={pending} library={library}/>
        <Canvas key={revision} ref={canvas} kind={kind} library={library} {...pending} base={base} initialDraft={doc.graph}
          onDraft={graph=>change({graph,...referencedGenerated(kind,graph,doc)})}/>
      </>}
    </div>
    {test&&<Run draft spec={test} local {...pending} close={()=>setTest(undefined)}/>}
  </section>
}
