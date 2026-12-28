import {useEffect,useRef,useState,useImperativeHandle,type RefObject} from 'react'
import {FileSpreadsheet,Play,Save,SquareTerminal,X} from 'lucide-react'
import {ref,kinds,nextPatch,pretty,parseObject,type Spec,type Kind,type Meta} from './model.ts'
import {useSession} from './session.tsx'
import {Composer} from './Composer.tsx'
import {Run} from './Run.tsx'
import {Canvas} from './Canvas.tsx'
import {excelStep} from './excel.ts'

const template='def execute(inputs: dict, context: dict) -> dict:\n    text = inputs["text"].strip()\n    return {"text": text}'
const schema=(description:string)=>({type:'object',properties:{text:{type:'string',description}},required:['text'],additionalProperties:false})
const abilities={file_read:'读取文件',file_write:'写入文件',file_delete:'删除文件',network:'网络',clipboard:'剪贴板',desktop_control:'桌面控制',subprocess:'子进程',database:'数据库'}
type Props={beforeLeave:RefObject<null|(()=>Promise<boolean>)>;kind:Kind;base?:Spec;library:Meta[];done:(m:Meta)=>void;cancel:()=>void}
type Settings={platforms?:string[];category?:string;tags?:string[];idempotent?:boolean;max_retries?:number;retry_interval_seconds?:number}
function initial(base?:Spec & Settings){
  return {uuid:base?.uuid??crypto.randomUUID(),name:base?.name??'',description:base?.description??'',scenes:base?.scenarios.join('\n')??'',
    category:base?.category??'general',tags:base?.tags?.join('，')??'',changelog:'',
    input:pretty(base?.input_schema??schema('输入文本')),output:pretty(base?.output_schema??schema('处理后的文本')),
    code:base?.code??template,timeout:base?.timeout_seconds??60,confirm:base?!!base.confirm_required:true,
    platforms:base?.platforms??['windows','macos'],abilities:base?.capabilities??[],
    deps:base?.dependencies?.map(d=>d.name+'=='+d.version).join('\n')??'',
    idempotent:base?.idempotent??false,retries:base?.max_retries??0,interval:base?.retry_interval_seconds??3}
}
type Draft=ReturnType<typeof initial> & {graph?:unknown;generated?:boolean}
type Stored={document:Draft;updated_at:string}
function slot({kind,base}:Props){return {kind,base:base?ref(base):undefined}}
export function Editor(props:Props){
  const {call}=useSession()
  const [stored,setStored]=useState<Stored|null>(),[error,fail]=useState('')
  useEffect(()=>{call<Stored|null>('draftGet',slot(props)).then(setStored).catch(e=>fail(String(e)))},[])
  if(stored===undefined)return <main><p>{error||'正在读取草稿…'}</p><button onClick={props.cancel}>返回</button></main>
  return <DocumentEditor key={stored?.updated_at??'new'} {...props} stored={stored} discard={()=>setStored(null)}/>
}
function DocumentEditor(props:Props & {stored:Stored|null;discard:()=>void}){
  const {kind,base,library,done,cancel,stored,discard}=props
  const {call}=useSession()
  const version=base?nextPatch(base,library):'1.0.0'
  const [doc,update]=useState<Draft>(()=>stored?.document??initial(base))
  const [error,fail]=useState(''),[busy,setBusy]=useState(false),[note,notify]=useState(stored?'已恢复本机草稿':'')
  const [revision,remount]=useState(0)
  const [test,setTest]=useState<Spec>()
  const canvas=useRef<{compile:()=>Promise<object>}>(null)
  const latest=useRef(doc), queue=useRef(Promise.resolve()), timer=useRef<number|undefined>(undefined)
  function persist(){
    window.clearTimeout(timer.current)
    const document=latest.current
    const task=queue.current.catch(()=>{}).then(()=>call<void>('draftPut',{...slot(props),document}))
    queue.current=task
    task.then(()=>{if(document===latest.current)notify('草稿已保存到本机')},e=>notify('草稿保存失败 · '+String(e)))
    return task
  }
  function change(patch:Partial<Draft>){
    latest.current={...latest.current,...patch}
    update(latest.current);notify('正在编辑')
    window.clearTimeout(timer.current)
    timer.current=window.setTimeout(persist,1200)
  }
  useEffect(()=>()=>window.clearTimeout(timer.current),[])
  function applyExcelTemplate(){
    if(note&&!window.confirm('用 Excel 整理模板替换当前步骤草稿？已保存的版本不会改变。'))return
    change({...initial({...excelStep,uuid:doc.uuid,version}),generated:false})
    fail('')
  }
  async function clear(){
    if(!window.confirm('丢弃当前草稿？已保存版本会保留。'))return
    setBusy(true);window.clearTimeout(timer.current)
    try{
      await queue.current.catch(()=>{})
      await call('draftDelete',slot(props))
      if(stored)discard()
      else cancel()
    }catch(e){fail(String(e));setBusy(false)}
  }
  useImperativeHandle(props.beforeLeave,()=>async()=>{
    if(busy||test)return false
    if(!note||note==='已恢复本机草稿'||note==='草稿已保存到本机')return true
    if(!window.confirm('离开编辑器前将自动保存本机草稿，确认切换？'))return false
    setBusy(true)
    try{await persist();return true}
    catch(e){fail('草稿保存失败，已留在编辑页。'+String(e));setBusy(false);return false}
  })
  async function exit(){
    setBusy(true)
    try{if(note)await persist();cancel()}
    catch(e){fail(String(e));setBusy(false)}
  }
  async function save(debug=false){
    setBusy(true);fail('')
    try{
      if(!doc.name.trim()||!doc.description.trim()||!doc.scenes.trim())throw Error('请填写名称、功能描述与使用场景。')
      if(!doc.category.trim())throw Error('请填写分类。')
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
      const spec={...base,...content,uuid:doc.uuid,kind,version,name:doc.name.trim(),description:doc.description.trim(),
        category:doc.category.trim(),tags:Array.from(new Set(doc.tags.split(/[,，]/).map(t=>t.trim()).filter(Boolean))),
        changelog:doc.changelog.trim()||(base?'基于 '+base.version+' 修订':'初始版本'),
        scenarios:doc.scenes.split('\n').map(x=>x.trim()).filter(Boolean)}
      window.clearTimeout(timer.current)
      await queue.current.catch(()=>{})
      if(debug){
        if(note)await persist()
        setTest(spec as Spec);setBusy(false);return
      }
      const saved=await call<Meta>('save',{spec,generated:doc.generated===true})
      try{await call('draftDelete',slot(props))}catch{window.alert('版本已保存，草稿清理失败。')}
      done(saved)
    }catch(e){fail(String(e));setBusy(false)}
  }
  function toggle(key:'abilities'|'platforms',item:string){
    const list=doc[key]
    change({[key]:list.includes(item)?list.filter(x=>x!==item):[...list,item]})
  }
  return <section className={'editor studio '+(kind==='step'?'script-editor':'graph-editor')}>
    <header><h2>{base?'修订':'新建'}{kinds[kind]}</h2><code>v{version}</code>
      <small className="grow" role="status">{note}</small>
      {!base&&kind==='step'&&<button disabled={busy} onClick={applyExcelTemplate} title="读取 .xlsx，整理首张表并另存为新文件"><FileSpreadsheet/>Excel 模板</button>}
      {!base&&!busy&&<Composer kind={kind} onApply={patch=>{change({...patch,generated:true});remount(n=>n+1)}}/>}
      <button disabled={busy} onClick={()=>save(true)}><Play/>调试</button>
      {note&&<button disabled={busy} onClick={clear}>丢弃草稿</button>}
      <button disabled={busy} onClick={exit}><X/>返回</button>
      <button className="primary" disabled={busy} onClick={()=>save()}><Save/>{busy?'处理中…':'保存版本'}</button>
    </header>
    {error&&<div className="error" role="alert">{error}</div>}
    <div inert={busy}>
      <div className="meta-fields">
        <label>名称<input autoFocus value={doc.name} placeholder={kinds[kind]+'名称'} onChange={e=>change({name:e.target.value})}/></label>
        <label>功能描述<input value={doc.description} placeholder="说明用途和处理结果" onChange={e=>change({description:e.target.value})}/></label>
        <label>使用场景<textarea rows={1} value={doc.scenes} placeholder="每行一个场景" onChange={e=>change({scenes:e.target.value})}/></label>
      </div>
      <details className="settings">
        <summary>分类、标签与版本说明{kind==='step'?' · 运行设置与依赖':''}</summary>
        <div className="meta-fields">
          <label>分类<input value={doc.category} onChange={e=>change({category:e.target.value})}/></label>
          <label>标签<input value={doc.tags} placeholder="逗号分隔" onChange={e=>change({tags:e.target.value})}/></label>
          <label>变更说明<input value={doc.changelog} onChange={e=>change({changelog:e.target.value})}/></label>
        </div>
        {kind==='step'&&<>
          <div className="options">{['windows','macos'].map(os=><label key={os}><input type="checkbox" checked={doc.platforms.includes(os)} onChange={()=>toggle('platforms',os)}/>{os==='windows'?'Windows':'macOS'}</label>)}
          <label><input type="checkbox" checked={doc.confirm} onChange={e=>change({confirm:e.target.checked})}/>每次执行前确认</label>
          <label><input type="checkbox" checked={doc.idempotent} onChange={e=>change({idempotent:e.target.checked})}/>可安全重复执行</label></div>
          <div className="meta-fields">
            <label>超时（秒）<input type="number" min={1} max={3600} value={doc.timeout} onChange={e=>change({timeout:Number(e.target.value)})}/></label>
            <label>连接被拒绝时重试次数<input type="number" disabled={!doc.idempotent} min={0} value={doc.idempotent?doc.retries:0} onChange={e=>change({retries:Number(e.target.value)})}/></label>
            <label>重试间隔（秒）<input type="number" min={0} disabled={!doc.idempotent} value={doc.interval} onChange={e=>change({interval:Number(e.target.value)})}/></label>
          </div>
          <div className="options">能力声明{Object.entries(abilities).map(([id,name])=><label key={id}><input type="checkbox" checked={doc.abilities.includes(id)} onChange={()=>toggle('abilities',id)}/>{name}</label>)}</div>
          <label>依赖包（每行一个，包名==精确版本）<textarea rows={2} placeholder="openpyxl==3.1.5" value={doc.deps} onChange={e=>change({deps:e.target.value})}/></label>
          <p>首次运行时，客户端从获准的 Wheel 目录或内网源自动安装依赖。后续运行会复用匹配的虚拟环境。</p>
        </>}
      </details>
      {kind==='step'?<>
        <div className="sheet"><h3><SquareTerminal/>Python 脚本</h3><textarea className="code dark" spellCheck={false} aria-label="代码" value={doc.code} onChange={e=>change({code:e.target.value})}/></div>
        <p className="file-hint">文件路径使用 string 类型。选择已有文件或返回生成的文件用 <code>"format": "file"</code>，选择另存位置用 <code>"format": "save-file"</code>。</p>
        <div className="columns">
          <label className="sheet">输入 JSON Schema<textarea className="code" spellCheck={false} value={doc.input} onChange={e=>change({input:e.target.value})}/></label>
          <label className="sheet">输出 JSON Schema<textarea className="code" spellCheck={false} value={doc.output} onChange={e=>change({output:e.target.value})}/></label>
        </div>
      </>:<Canvas key={revision} ref={canvas} kind={kind} library={library} base={base} initialDraft={doc.graph} onDraft={(graph:unknown)=>change({graph})}/>}
    </div>
    {test&&<Run draft spec={test} local close={()=>setTest(undefined)}/>}
  </section>
}
