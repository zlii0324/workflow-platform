import {useEffect,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Play,Plus,ChevronDown,ChevronUp,ChevronRight,Search,RefreshCw,CircleCheck,Database,Code2,Braces,Workflow,Layers3,X,Trash2,CircleAlert,Library,ArrowRight,SquareTerminal,PackagePlus,Save,Pencil,LogOut,CircleUserRound} from 'lucide-react'
import {kinds,key,ref,compose,pretty,parseObject,initial,nextPatch,isLocal,type Kind,type Spec,type Meta,type Ref,type Schema} from './model.ts'
import {SessionGate,useSession} from './session.tsx'
import './theme.css'

const icons={step:Code2,workflow:Workflow,assistant:Layers3,all:Library}
const options=['step','workflow','assistant'] as Kind[]
function Icon({kind}:{kind:Kind}){
  const Glyph=icons[kind]
  return <span className={'icon '+kind}><Glyph size={19}/></span>
}
function Parameters({schema,label}:{schema:Schema,label:string}){
  return <div className="params"><h4>{label}</h4>
    {Object.entries(schema.properties??{}).map(([name,p])=>
      <div className="param" key={name}><strong>{name}{schema.required?.includes(name)&&<small> *</small>}</strong><code>{p.type}</code><span>{p.description}</span></div>)}
    {!Object.keys(schema.properties).length&&<p>无{label}</p>}
  </div>
}
function Nodes({items,onChange,onOpen}:{items:Meta[],onChange?:(items:Meta[])=>void,onOpen?:(m:Meta)=>void}){
  const swap=(i:number,j:number)=>{const updated=[...items];[updated[i],updated[j]]=[updated[j],updated[i]];onChange?.(updated)}
  return <div className="chain">{items.map((item,i)=>
    <div className="node" key={i}>
      <span className="num">{String(i+1).padStart(2,'0')}</span>
      <Icon kind={item.kind}/><div className="grow"><b>{item.name}</b><p>{item.description}</p></div><code>v{item.version}</code>
      {onChange?<><button title="上移" disabled={i===0} onClick={()=>swap(i,i-1)}><ChevronUp/></button>
        <button title="下移" disabled={i===items.length-1} onClick={()=>swap(i,i+1)}><ChevronDown/></button>
        <button title="移除" onClick={()=>onChange(items.filter((_,pos)=>pos!==i))}><Trash2/></button></>:
        <button onClick={()=>onOpen?.(item)}>查看<ChevronRight/></button>}
    </div>)}</div>
}

const sample:Schema={type:'object',properties:{text:{type:'string',description:'输入文本'}},required:['text']}
const template='def execute(inputs: dict, context: dict) -> dict:\n    text = inputs["text"].strip()\n    return {"text": text}'
function Editor({kind,base,library,done,cancel}:{kind:Kind,base?:Spec,library:Meta[],done:(m:Meta)=>void,cancel:()=>void}){
  const {call}=useSession()
  const read=(resource:Ref)=>call<Spec>('get',ref(resource))
  const version=base?nextPatch(base,library):'1.0.0'
  const scenes=base?.scenarios.join('\n')??''
  const [name,setName]=useState(base?.name??''),[desc,setDesc]=useState(base?.description??''),[scene,setScene]=useState(scenes)
  const [input,setInput]=useState(pretty(base?.input_schema??sample)),[output,setOutput]=useState(pretty(base?.output_schema??{...sample,properties:{text:{type:'string',description:'处理后的文本'}}}))
  const [code,setCode]=useState(base?.code??template),[nodes,setNodes]=useState<Meta[]>([]),[error,setError]=useState(''),[saving,setSaving]=useState(false)
  const child=kind==='workflow'?'step':'workflow'
  async function save(){
    setSaving(true)
    try{
      if(!name.trim()||!desc.trim()||!scene.trim())throw Error('请填写名称、功能描述与使用场景。')
      const spec={...base,kind,uuid:base?.uuid??crypto.randomUUID(),version,
        name:name===base?.name?name:name.trim(),description:desc===base?.description?desc:desc.trim(),
        scenarios:base&&scene===scenes?base.scenarios:scene.split('\n').map(x=>x.trim()).filter(Boolean),
        ...(kind==='step'?{
          ...(!base?{timeout_seconds:60,confirm_required:true,capabilities:[],dependencies:[]}:{}),
          code,input_schema:parseObject(input),output_schema:parseObject(output)
        }:compose(kind,await Promise.all(nodes.map(read))))}
      await call('save',{spec})
      done(spec)
    }catch(e){setError(String(e));setSaving(false)}
  }
  return <section className="editor">
    <header><Icon kind={kind}/><h2>{base?'编辑为新版本':'新建'+kinds[kind]}</h2><code>v{version}</code><div className="grow"/><button disabled={saving} onClick={cancel}>取消</button><button className="primary" disabled={saving} onClick={save}><Save/>保存到本地</button></header>
    {error&&<div className="error" role="alert">{error}</div>}
    {base&&<div className="notice">基于 v{base.version} 创建 v{version}，原版本和引用它的流程保持不变。</div>}
    <div className="fields sheet">
      <label>名称<input autoFocus value={name} placeholder="给资源命名" onChange={e=>setName(e.target.value)}/></label>
      {base?<><label>功能描述<textarea rows={2} value={desc} onChange={e=>setDesc(e.target.value)}/></label>
        <label>使用场景（每行一个）<textarea rows={2} value={scene} onChange={e=>setScene(e.target.value)}/></label></>:<>
      <label>功能描述<input value={desc} placeholder="说明输入、处理和结果" onChange={e=>setDesc(e.target.value)}/></label>
      <label>使用场景<input value={scene} placeholder="什么时候使用？" onChange={e=>setScene(e.target.value)}/></label></>}
    </div>
    {kind==='step'?<>
      <div className="sheet"><h3><SquareTerminal/>Python 脚本</h3><textarea className="code dark" spellCheck={false} aria-label="代码" value={code} onChange={e=>setCode(e.target.value)}/><p>保存前请核对参数和脚本。此编辑器适用于仅依赖标准库的自编脚本。</p></div>
      <div className="columns">
        <label className="sheet">输入 JSON Schema<textarea className="code" spellCheck={false} value={input} onChange={e=>setInput(e.target.value)}/></label>
        <label className="sheet">输出 JSON Schema<textarea className="code" spellCheck={false} value={output} onChange={e=>setOutput(e.target.value)}/></label>
      </div></>:<div className="sheet">
        <h3><Workflow/>串行编排</h3><p>以第一个节点的输入作为入口，后续参数按名称与类型匹配上一节点输出，最后一个节点返回结果。</p>
        <Nodes items={nodes} onChange={setNodes}/>
        <select aria-label="添加节点" value="" onChange={e=>{const found=library.find(it=>key(it)===e.target.value);if(found)setNodes([...nodes,found])}}>
          <option value="">添加本地{kinds[child]}</option>
          {library.filter(it=>it.kind===child&&isLocal(it)).map(it=><option key={key(it)} value={key(it)}>{it.name}　v{it.version}</option>)}
        </select>
        {!library.some(it=>it.kind===child&&isLocal(it))&&<p>请先在资源库创建{kinds[child]}。</p>}
      </div>}
  </section>
}

function Run({spec,close}:{spec:Spec,close:()=>void}){
  const {call}=useSession()
  const [text,set]=useState(initial(spec.input_schema)),[busy,wait]=useState(false),[result,show]=useState(''),[error,fail]=useState('')
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{dialog.current?.showModal()},[])
  async function run(){
    wait(true);fail('');show('')
    try{const inputs=parseObject(text);const data=await call('run',{...ref(spec),inputs,confirmed:true});show(pretty(data))}
    catch(e){fail(String(e))}
    finally{wait(false)}
  }
  return <dialog ref={dialog} onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <header><Icon kind={spec.kind}/><h2 className="grow">{spec.name}</h2><code>v{spec.version}</code><button title="关闭" disabled={busy} onClick={close}><X/></button></header>
    <div className="notice"><CircleAlert/>本机原生执行，脚本可使用当前账号权限。请先检查所有依赖步骤。</div>
    <label>运行参数 JSON<textarea autoFocus className="code" spellCheck={false} value={text} disabled={busy} onChange={e=>set(e.target.value)}/></label>
    {result&&<><h3><CircleCheck/>运行结果</h3><pre>{result}</pre></>}
    {error&&<div className="error" role="alert">{error}</div>}
    <footer><button disabled={busy} onClick={close}>关闭</button><button className="primary" disabled={busy} onClick={run}><Play/>{busy?'等待执行…':result?'再次运行':'继续确认'}</button></footer>
  </dialog>
}

function Detail({spec,library,open,revise}:{spec:Spec,library:Meta[],open:(r:Ref)=>void,revise:()=>void}){
  const local=isLocal(library.find(it=>key(it)===key(spec)))
  const [run,setRun]=useState(false),[view,setView]=useState(false)
  const steps=(spec.nodes??[]).map(n=>library.find(it=>key(it)===key(n))??{...n,kind:spec.kind==='workflow'?'step':'workflow',name:'缺少本地版本',description:key(n)} as Meta)
  return <section>
    <header className="detail"><Icon kind={spec.kind}/><h2>{spec.name}</h2><code>v{spec.version}</code><div className="grow"/>
      {local&&spec.kind==='step'&&<button onClick={revise}><Pencil/>编辑为新版本</button>}
      <button onClick={()=>setView(!view)}><Braces/>{view?'返回详情':'查看定义'}</button>
      {local&&<button className="primary" onClick={()=>setRun(true)}><Play/>本机运行</button>}</header>
    {!local&&<div className="notice"><CircleAlert/>导入只读。运行前需通过命令行验证执行许可。</div>}
    {view?<pre>{pretty(spec)}</pre>:<>
      <div className="sheet overview"><h3>{kinds[spec.kind]}说明</h3><p>{spec.description}</p>
        <h4>使用场景</h4>{spec.scenarios.map((s,i)=><p key={i}>{s}</p>)}</div>
      {spec.kind==='step'?<div className="sheet"><h3><Code2/>Python 源码</h3><pre className="dark">{spec.code}</pre></div>:
        <div className="sheet"><h3><Workflow/>引用的{kinds[spec.kind==='workflow'?'step':'workflow']} <code>{steps.length}</code></h3>
          <Nodes items={steps} onOpen={open}/></div>}
      <div className="sheet columns"><Parameters schema={spec.input_schema} label="输入参数"/><Parameters schema={spec.output_schema} label="输出参数"/></div>
      <p className="uuid">UUID　{spec.uuid}</p>
    </>}
    {local&&run&&<Run spec={spec} close={()=>setRun(false)}/>}
  </section>
}

function Workspace(){
  const {user,call,logout,running,leaving}=useSession()
  const [items,setItems]=useState<Meta[]>([]),[item,setItem]=useState<Spec>(),[filter,menu]=useState<'all'|Kind>('all')
  const [search,query]=useState(''),[editor,edit]=useState<Kind|'revision'>(),[error,fail]=useState(''),[loading,busy]=useState(false)
  const seq=useRef(0)
  const visible=items.filter(it=>(filter==='all'||it.kind===filter)&&(it.name+' '+it.description).toLowerCase().includes(search.toLowerCase()))
  async function open(r:Ref){
    const token=++seq.current
    setItem(undefined);busy(true);fail('')
    try{const s=await call<Spec>('get',ref(r));if(token===seq.current)setItem(s)}
    catch(e){if(token===seq.current)fail(String(e))}
    finally{if(token===seq.current)busy(false)}
  }
  async function reload(select?:Ref,seed=false){
    ++seq.current;busy(true);fail('')
    try{
      if(seed)await call('seed')
      const list=await call<Meta[]>('list');setItems(list)
      const focus=select??list.find(x=>item&&key(x)===key(item))??list.find(x=>x.kind==='assistant')??list[0]
      if(focus)await open(focus)
      else setItem(undefined)
    }catch(e){fail(String(e))}
    finally{busy(false)}
  }
  useEffect(()=>{reload()},[])
  function changeFilter(k:'all'|Kind){menu(k);query('');const first=items.find(x=>k==='all'||x.kind===k);if(first)open(first);else {++seq.current;setItem(undefined)}}
  const name=filter==='all'?'全部资源':kinds[filter]+'库'
  return <div className="app">
    <nav><div className="brand"><b><Workflow size={24}/></b>工作流平台</div>
      <small>本地工作区</small>
      {(['all',...options] as const).map(k=>{const Glyph=icons[k];return <button disabled={!!editor||loading} className={filter===k?'active':''} key={k} onClick={()=>changeFilter(k)}><Glyph/><span className="grow">{k==='all'?'全部资源':kinds[k]+'库'}</span><small>{items.filter(i=>k==='all'||i.kind===k).length}</small></button>})}
      <div className="grow"/><div className="local"><Database/>仅本地保存</div>
      <div className="account">
        <CircleUserRound size={19}/>
        <div className="grow" title={user.display_name+' · '+user.login}>
          <strong>{user.display_name||user.login}</strong>
          <small>{user.admin?'管理员':'用户'} · {user.login}</small>
        </div>
        <button title="退出登录" aria-label="退出登录" disabled={running||leaving}
          onClick={()=>{if(!editor||window.confirm('未保存的修改将丢失，确认退出登录？'))logout()}}><LogOut/></button>
      </div>
    </nav>
    {editor?<Editor kind={editor==='revision'?'step':editor} base={editor==='revision'?item:undefined} library={items} done={async m=>{edit(undefined);menu('all');query('');await reload(m)}} cancel={()=>edit(undefined)}/>:<>
      <aside><header><h2 className="grow">{name}</h2><button disabled={loading} title="刷新" onClick={()=>reload()}><RefreshCw/></button></header>
        <div className="search"><Search size={15}/><input placeholder="搜索名称或描述" value={search} onChange={e=>query(e.target.value)}/></div>
        <div className="create">{options.map(k=><button disabled={loading} key={k} onClick={()=>edit(k)}><Plus/>{kinds[k]}</button>)}</div>
        <div className="list">{visible.map(it=><button key={key(it)} disabled={loading} className={item&&key(item)===key(it)?'selected':''} onClick={()=>open(it)}>
          <Icon kind={it.kind}/><span className="grow"><strong>{it.name}</strong><p>{kinds[it.kind]}　v{it.version}{!isLocal(it)&&'　导入只读'}</p></span></button>)}
          {!visible.length&&<p>{loading?'读取中…':search?'没有匹配的资源':'此分类暂无资源'}</p>}</div>
      </aside>
      <main>{error&&<div className="error" role="alert">{error}</div>}
        {item?<Detail key={key(item)} spec={item} revise={()=>edit('revision')} library={items} open={r=>{menu('all');query('');open(r)}}/>:loading?<div className="empty" role="status">正在读取本地资源…</div>:
          <div className="empty"><div className="tiles">{options.map(k=><Icon key={k} kind={k}/>)}</div>
            <h1>从一个步骤开始</h1>
            <p>用 Python 定义步骤，串联为流程，再组合成助手。</p>
            <footer><button disabled={loading} onClick={()=>reload(undefined,true)}><PackagePlus/>载入示例</button><button disabled={loading} className="primary" onClick={()=>edit('step')}>新建步骤<ArrowRight/></button></footer></div>}
      </main></>}
  </div>
}
createRoot(document.getElementById('root')!).render(<SessionGate><Workspace/></SessionGate>)
