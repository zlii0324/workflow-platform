import {fieldLabel} from './inputModel.ts'
import {useEffect,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Play,Plus,Search,RefreshCw,Database,Code2,Braces,Workflow,Layers3,CircleAlert,Library,ArrowRight,PackagePlus,Pencil,LogOut,CircleUserRound,Cloud,CloudOff,Settings2} from 'lucide-react'
import {kinds,key,ref,pretty,isLocal,type Kind,type Spec,type Meta,type Ref,type Schema} from './model.ts'
import {Editor} from './Editor.tsx'
import {AiSettingsButton} from './AiSettings.tsx'
import {Run} from './Run.tsx'
import {DemoPicker,DemoGuide} from './Demos.tsx'
import {GraphPreview} from './Canvas.tsx'
import {UploadButton,SharedLibrary} from './Sharing.tsx'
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
      <div className="param" key={name}><strong>{name}{schema.required?.includes(name)&&<small> *</small>}</strong><code>{fieldLabel(p)}</code><span>{p.description}</span></div>)}
    {!Object.keys(schema.properties??{}).length&&<p>无{label}</p>}
  </div>
}
function Detail({spec,library,open,revise,goShared}:{goShared:(id:string)=>void,spec:Spec,library:Meta[],open:(r:Ref)=>void,revise:()=>void}){
  const local=isLocal(library.find(it=>key(it)===key(spec)))
  const [run,setRun]=useState(false),[view,setView]=useState(false)
  return <section>
    <header className="detail"><Icon kind={spec.kind}/><h2>{spec.name}</h2><code>v{spec.version}</code><div className="grow"/>
      {local&&<button onClick={revise}><Pencil/>修订版本</button>}
      <button onClick={()=>setView(!view)}><Braces/>{view?'返回详情':'查看定义'}</button>
      {local&&<UploadButton spec={spec} onShared={goShared}/>}
      <button className="primary" onClick={()=>setRun(true)}><Play/>本机运行</button></header>
    {!local&&<div className="notice"><CircleAlert/>已导入 · 只读版本。运行时自动检查执行许可。</div>}
    {local&&!view&&<DemoGuide spec={spec} library={library} open={open}/>}
    {view?<pre>{pretty(spec)}</pre>:<>
      <div className="sheet overview"><h3>{kinds[spec.kind]}说明</h3><p>{spec.description}</p>
        <h4>使用场景</h4>{spec.scenarios.map((s,i)=><p key={i}>{s}</p>)}</div>
      {spec.kind==='step'?<div className="sheet"><h3><Code2/>Python 源码</h3><pre className="dark">{spec.code}</pre></div>:
        <GraphPreview spec={spec} library={library} onOpen={open}/>}
      <div className="sheet columns"><Parameters schema={spec.input_schema} label="输入参数"/><Parameters schema={spec.output_schema} label="输出参数"/></div>
      <p className="uuid">UUID　{spec.uuid}</p>
    </>}
    {run&&<Run spec={spec} local={local} close={()=>setRun(false)}/>}
  </section>
}

function Workspace(){
  const {user,call,logout,running,leaving}=useSession()
  const [items,setItems]=useState<Meta[]>([]),[item,setItem]=useState<Spec>(),[filter,menu]=useState<'all'|Kind>('all')
  const [search,query]=useState(''),[editor,edit]=useState<Kind|'revision'>(),[error,fail]=useState(''),[loading,busy]=useState(false)
  const [shared,goShared]=useState<string>()
  const [showDemos,pickDemo]=useState(false)
  const listBox=useRef<HTMLDivElement>(null)
  const seq=useRef(0)
  const beforeLeave=useRef<null|(()=>Promise<boolean>)>(null)
  const switching=useRef(false)
  async function navigate(next:()=>void){
    if(switching.current||running||leaving)return
    switching.current=true
    try{
      if(editor && beforeLeave.current && !await beforeLeave.current())return
      edit(undefined)
      next()
    }finally{switching.current=false}
  }
  const visible=items.filter(it=>(filter==='all'||it.kind===filter)&&[it.name,it.description,it.category,...(it.tags??[])].join(' ').toLowerCase().includes(search.toLowerCase()))
  async function open(r:Ref){
    const token=++seq.current
    setItem(undefined);busy(true);fail('')
    try{const s=await call<Spec>('get',ref(r));if(token===seq.current)setItem(s)}
    catch(e){if(token===seq.current)fail(String(e))}
    finally{if(token===seq.current)busy(false)}
  }
  async function reload(select?:Ref){
    const token=++seq.current;busy(true);fail('')
    try{
      const list=await call<Meta[]>('list');if(token!==seq.current)return;setItems(list)
      const focus=select??list.find(x=>item&&key(x)===key(item))??list.find(x=>x.kind==='assistant')??list[0]
      if(focus)await open(focus)
      else setItem(undefined)
    }catch(e){if(token===seq.current)fail(String(e))}
    finally{if(token===seq.current)busy(false)}
  }
  useEffect(()=>{reload()},[])
  useEffect(()=>{listBox.current?.querySelector('.selected')?.scrollIntoView?.({block:'nearest'})},[item])
  const demoButton=<button disabled={loading} onClick={()=>pickDemo(true)}><PackagePlus/>载入示例</button>
  function changeFilter(k:'all'|Kind){goShared(undefined);menu(k);query('');const first=items.find(x=>k==='all'||x.kind===k);if(first)open(first);else {++seq.current;setItem(undefined)}}
  const name=filter==='all'?'全部资源':kinds[filter]+'库'
  return <div className="app">
    <nav><div className="brand"><b><Workflow size={24}/></b>工作流平台</div>
      <small>本地工作区</small>
      {(['all',...options] as const).map(k=>{const Glyph=icons[k];return <button disabled={running||leaving} className={shared===undefined&&filter===k?'active':''} key={k} onClick={()=>navigate(()=>changeFilter(k))}><Glyph/><span className="grow">{k==='all'?'全部资源':kinds[k]+'库'}</span><small>{items.filter(i=>k==='all'||i.kind===k).length}</small></button>})}
      <small>服务器</small>
      <button disabled={running||leaving} className={shared!==undefined?'active':''} onClick={()=>navigate(()=>goShared(''))}><Cloud/>共享库</button>
      {user.admin&&<button disabled={running||leaving||user.offline} onClick={()=>call('admin').catch(e=>window.alert(String(e)))}><Database/>管理后台</button>}
      <div className="grow"/>
      <AiSettingsButton disabled={running||leaving}/>
      {user.admin&&<button title="在文件夹中显示配置文件，修改后重启生效" disabled={running||leaving||user.offline}
        onClick={()=>call('config').catch(e=>window.alert(String(e)))}><Settings2/>本机配置</button>}
      <div className="local">{user.offline?<><CloudOff/>离线 · 本机工作区</>:shared!==undefined?<><Cloud/>已连接服务器</>:<><Database/>本机保存 · 手动上传</>}</div>
      <div className="account">
        <CircleUserRound size={19}/>
        <div className="grow" title={user.display_name+' · '+user.login}>
          <strong>{user.display_name||user.login}</strong>
          <small>{user.admin?'管理员':'用户'} · {user.login}</small>
        </div>
        <button title="退出登录" aria-label="退出登录" disabled={running||leaving}
          onClick={()=>navigate(logout)}><LogOut/></button>
      </div>
    </nav>
    {editor?<Editor beforeLeave={beforeLeave} kind={editor==='revision'?item!.kind:editor} base={editor==='revision'?item:undefined} library={items} done={async m=>{edit(undefined);menu('all');query('');await reload(m)}} cancel={()=>edit(undefined)}/>:shared!==undefined?
      <SharedLibrary focusId={shared||undefined} onDownloaded={r=>{goShared(undefined);menu('all');query('');void reload(r)}}/>:<>
      <aside><header><h2 className="grow">{name}</h2>{items.length>0&&demoButton}<button disabled={loading} title="刷新" onClick={()=>reload()}><RefreshCw/></button></header>
        <div className="search"><Search size={15}/><input placeholder="搜索名称、分类、标签或描述" value={search} onChange={e=>query(e.target.value)}/></div>
        <div className="create">{options.map(k=><button disabled={loading} key={k} onClick={()=>edit(k)}><Plus/>{kinds[k]}</button>)}</div>
        <div className="list" ref={listBox}>{visible.map(it=><button key={key(it)} disabled={loading} className={item&&key(item)===key(it)?'selected':''} onClick={()=>open(it)}>
          <Icon kind={it.kind}/><span className="grow"><strong>{it.name}</strong><p>{kinds[it.kind]}　v{it.version}{!isLocal(it)&&'　导入只读'}</p></span></button>)}
          {!visible.length&&<p>{loading?'读取中…':search?'没有匹配的资源':'此分类暂无资源'}</p>}</div>
      </aside>
      <main>{error&&<div className="error" role="alert">{error}</div>}
        {item?<Detail key={key(item)} goShared={goShared} spec={item} revise={()=>edit('revision')} library={items} open={r=>{menu('all');query('');open(r)}}/>:loading?<div className="empty" role="status">正在读取本地资源…</div>:
          <div className="empty"><div className="tiles">{options.map(k=><Icon key={k} kind={k}/>)}</div>
            <h1>从一个步骤开始</h1>
            <p>用 Python 定义步骤，串联为流程，再组合成助手。</p>
            <footer>{!items.length&&demoButton}<button disabled={loading} className="primary" onClick={()=>edit('step')}>新建步骤<ArrowRight/></button></footer></div>}
      </main>
      {showDemos&&<DemoPicker close={()=>pickDemo(false)} loaded={(list,focus)=>{
        pickDemo(false);menu('all');query('');setItems(list);void open(focus)
      }}/>}
    </>}
  </div>
}
createRoot(document.getElementById('root')!).render(<SessionGate><Workspace/></SessionGate>)
