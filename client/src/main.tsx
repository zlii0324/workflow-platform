import {fieldLabel} from './inputModel.ts'
import {useEffect,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Play,Plus,Search,RefreshCw,Database,Code2,Braces,Workflow,Layers3,CircleAlert,Library,PackagePlus,Pencil,LogOut,CircleUserRound,Cloud,CloudOff,PanelLeftClose,PanelLeftOpen,Activity} from 'lucide-react'
import {kinds,key,ref,pretty,isLocal,type Kind,type Spec,type Meta,type Ref,type Schema} from './model.ts'
import {Editor} from './Editor.tsx'
import {AiSettingsButton} from './AiSettings.tsx'
import {OpenCodeButton} from './OpenCode.tsx'
import {PlatformAI} from './PlatformAI.tsx'
import {Run} from './Run.tsx'
import {Residents,useResidents} from './Resident.tsx'
import {DemoPicker,DemoGuide} from './Demos.tsx'
import {GraphPreview} from './Canvas.tsx'
import {UploadButton,SharedLibrary} from './Sharing.tsx'
import {SessionGate,useSession} from './session.tsx'
import {LocalSettingsButton} from './LocalSettings.tsx'
import {confirmAction} from './confirm.ts'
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

    </>}
    {run&&<Run spec={spec} local={local} close={()=>setRun(false)}/>}
  </section>
}

function Workspace(){
  const {user,call,logout,running,leaving,refreshCatalog}=useSession()
  const [items,setItems]=useState<Meta[]>([]),[item,setItem]=useState<Spec>(),[filter,menu]=useState<'all'|Kind>('all')
  const [search,query]=useState(''),[editor,edit]=useState<Kind|'revision'>(),[error,fail]=useState(''),[loading,busy]=useState(false)
  const [shared,goShared]=useState<string>()
  const [resident,showResidents]=useState(false)
  const [aiPrompt,setPrompt]=useState<string>()
  const jobs=useResidents()
  const [collapsed,collapse]=useState(false),[notice,notify]=useState('')
  const [showDemos,pickDemo]=useState(false)
  const listBox=useRef<HTMLDivElement>(null)
  const seq=useRef(0),catalogSeq=useRef(0)
  const beforeLeave=useRef<null|(()=>Promise<boolean>)>(null)
  const switching=useRef(false)
  async function navigate(next:()=>void){
    if(switching.current||running||leaving)return
    switching.current=true
    try{
      if(editor && beforeLeave.current && !await beforeLeave.current())return
      edit(undefined)
      setPrompt(undefined)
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
  async function reload(select?:Ref,scope=filter){
    const token=++seq.current;catalogSeq.current++;busy(true);fail('')
    try{
      const target=select??item
      if(select)setItem(undefined)
      const result=await call<{items:Meta[];detail?:Spec;error?:string}>('browse',
        {kind:scope,...(target?ref(target):{})})
      if(token!==seq.current)return
      setItems(result.items);setItem(result.detail)
      if(result.error)fail(result.error)
    }catch(e){if(token===seq.current)fail(String(e))}
    finally{if(token===seq.current)busy(false)}
  }
  useEffect(()=>{void reload()},[])
  useEffect(()=>{
    if(!editor||running||leaving)return
    let mounted=true
    async function sync(){
      const token=++catalogSeq.current
      try{
        const rows=await call<Meta[]>('list')
        if(mounted&&token===catalogSeq.current){setItems(rows);fail('')}
      }catch(e){if(mounted&&token===catalogSeq.current)fail('步骤库刷新失败 · '+String(e))}
    }
    void sync()
    window.addEventListener('focus',sync)
    window.addEventListener('workflow:refresh',sync)
    return ()=>{
      mounted=false
      window.removeEventListener('focus',sync)
      window.removeEventListener('workflow:refresh',sync)
    }
  },[editor,running,leaving])
  useEffect(()=>window.workflow?.onMcpRefresh?.(()=>{
    // An external save must not replace the current selection or editor draft.
    if(editor)refreshCatalog()
    else void reload()
    notify('已将 OpenCode 创建的资源保存到本机')
  }),[editor,filter,item])
  useEffect(()=>{
    if(!notice)return
    const timer=window.setTimeout(()=>notify(''),3200)
    return ()=>window.clearTimeout(timer)
  },[notice])
  useEffect(()=>{listBox.current?.querySelector('.selected')?.scrollIntoView?.({block:'nearest'})},[item])
  function changeFilter(k:'all'|Kind){
    showResidents(false);goShared(undefined);menu(k);query('')
    if(item&&(k==='all'||item.kind===k)&&!loading&&!error)return
    const first=items.find(x=>k==='all'||x.kind===k)
    if(first)void open(first)
    else {++seq.current;setItem(undefined);busy(false);fail('')}
  }
  function openRelated(r:Ref){
    const related=items.find(it=>key(it)===key(r))
    if(filter!=='all')menu(related?.kind??'all')
    query('');void open(r)
  }
  const createKinds=filter==='all'?options:[filter]
  const name=filter==='all'?'全部资源':kinds[filter]+'库'
  return <div className={'app'+(collapsed?' collapsed':'')}>
    {notice&&<div className="status-note" role="status">{notice}</div>}
    {editor&&error&&<div className="status-note error" role="alert">{error}<button onClick={()=>window.dispatchEvent(new Event('workflow:refresh'))}>重试</button></div>}
    <nav aria-label="工作区导航"><div className="brand"><b><Workflow size={20}/></b><span>工作流平台</span>
      <button className="collapse-nav" aria-expanded={!collapsed} aria-label={collapsed?'展开导航':'折叠导航'} title={collapsed?'展开导航':'折叠导航'} onClick={()=>collapse(!collapsed)}>{collapsed?<PanelLeftOpen/>:<PanelLeftClose/>}</button></div>
      <PlatformAI disabled={running||leaving} onCreate={(kind,prompt)=>navigate(()=>{
        changeFilter(kind);setPrompt(prompt);edit(kind)
      })} onResidents={()=>navigate(()=>{goShared(undefined);showResidents(true);void jobs.refresh()})}/>
      <small>本地工作区</small>
      {(['all',...options] as const).map(k=>{const Glyph=icons[k],active=!resident&&shared===undefined&&filter===k;return <button disabled={running||leaving} title={k==='all'?'全部资源':kinds[k]+'库'} aria-current={active?'page':undefined} className={active?'active':''} key={k} onClick={()=>navigate(()=>changeFilter(k))}><Glyph/><span className="grow">{k==='all'?'全部资源':kinds[k]+'库'}</span><small>{items.filter(i=>k==='all'||i.kind===k).length}</small></button>})}
      <button title="长期运行助手" aria-label="长期运行助手" aria-description={'活跃任务 '+jobs.active.length+' 个'}
        className={'resident-link'+(resident?' active':'')} disabled={running||leaving} aria-current={resident?'page':undefined}
        onClick={()=>navigate(()=>{goShared(undefined);showResidents(true);void jobs.refresh()})}>
        <Activity/><span className="grow">长期运行助手</span><small className={jobs.active.length?'resident-count':''}>{jobs.active.length}</small>
      </button>
      <small>服务器</small>
      <button title="共享库" disabled={running||leaving} className={shared!==undefined?'active':''} onClick={()=>navigate(()=>{showResidents(false);goShared('')})}><Cloud/>共享库</button>
      {user.admin&&<button title="管理后台" disabled={running||leaving||user.offline} onClick={()=>call('admin').catch(e=>window.alert(String(e)))}><Database/>管理后台</button>}
      <div className="grow"/>
      <OpenCodeButton disabled={running||leaving}/>
      <AiSettingsButton disabled={running||leaving}/>
      {user.admin&&<LocalSettingsButton disabled={running||leaving||user.offline||!!editor} onApplied={()=>notify('本机配置已保存并生效')}/>}
      <div className="local">{user.offline?<><CloudOff/>离线 · 本机工作区</>:shared!==undefined?<><Cloud/>已连接服务器</>:<><Database/>本机保存 · 手动上传</>}</div>
      <div className="account">
        <CircleUserRound size={19}/>
        <div className="grow" title={user.display_name+' · '+user.login}>
          <strong>{user.display_name||user.login}</strong>
          <small>{user.admin?'管理员':'用户'} · {user.login}</small>
        </div>
        <button title="退出登录" aria-label="退出登录" disabled={running||leaving}
          onClick={async()=>{if(await confirmAction('退出当前账号？','将结束本机登录会话，重新访问需输入账号密码。'+
            (jobs.active.length?'当前 '+jobs.active.length+' 个长期运行任务将停止，已完成的操作不会撤销。':'退出会停止当前账号的长期运行任务。'),'退出登录'))void navigate(logout)}}><LogOut/></button>
      </div>
    </nav>
    {resident?<Residents jobs={jobs} library={items} loading={loading} error={error} reload={()=>reload()} openLibrary={()=>changeFilter('assistant')}/>:
      editor?<Editor key={editor+String(aiPrompt)} aiPrompt={aiPrompt} beforeLeave={beforeLeave} kind={editor==='revision'?item!.kind:editor} base={editor==='revision'?item:undefined} library={items} done={async m=>{edit(undefined);setPrompt(undefined);query('');await reload(m)}} cancel={()=>{edit(undefined);setPrompt(undefined)}}/>:shared!==undefined?
      <SharedLibrary focusId={shared||undefined} onDownloaded={r=>{goShared(undefined);menu('all');query('');void reload(r,'all')}}/>:<>
      <aside><header><h2 className="grow">{name}</h2>{filter==='all'&&<button disabled={loading} onClick={()=>pickDemo(true)}><PackagePlus/>载入示例</button>}<button disabled={loading} title="刷新" onClick={()=>reload()}><RefreshCw/></button></header>
        <div className="search"><Search size={15}/><input aria-label="搜索本地资源" placeholder="搜索名称、分类、标签或描述" value={search} onChange={e=>query(e.target.value)}/></div>
        <div className="create">{createKinds.map(k=><button disabled={loading||running||leaving} key={k} className={filter==='all'?undefined:'primary'} aria-label={'新增'+kinds[k]} onClick={()=>edit(k)}><Plus/>{filter==='all'?kinds[k]:'新增'+kinds[k]}</button>)}</div>
        <div className="list" ref={listBox}>{visible.map(it=><button key={key(it)} disabled={loading} className={item&&key(item)===key(it)?'selected':''} onClick={()=>open(it)}>
          <Icon kind={it.kind}/><span className="grow"><strong title={it.name}>{it.name}</strong><p>{kinds[it.kind]}　v{it.version}{!isLocal(it)&&'　导入只读'}</p></span></button>)}
          {!visible.length&&!error&&(loading?<div role="status" className="skeleton">读取资源列表…</div>:<>
            <p>{search?'没有匹配的资源':'此分类暂无资源'}</p>
            {search&&<button onClick={()=>query('')}>清空搜索</button>}
          </>)}</div>
      </aside>
      <main>{error&&<div className="error" role="alert">LOCAL_LIBRARY · {error} <button onClick={()=>reload()}>重新加载</button></div>}
        {item?<Detail key={key(item)} goShared={goShared} spec={item} revise={()=>edit('revision')} library={items} open={openRelated}/>:loading?<div className="skeleton" role="status">正在读取本地资源…</div>:!error&&
          <div className="empty">
            <h2>{filter==='all'?'本地库暂无资源':name+'暂无资源'}</h2>
            <p>{filter==='all'?'在左侧选择资源类型开始创建，或载入示例查看运行方式。':'点击左侧「新增'+kinds[filter]+'」开始创建。'}</p>
          </div>}
      </main>
      {showDemos&&<DemoPicker close={()=>pickDemo(false)} loaded={(list,focus)=>{
        pickDemo(false);menu('all');query('');setItems(list);void open(focus)
      }}/>}
    </>}
  </div>
}
createRoot(document.getElementById('root')!).render(<SessionGate><Workspace/></SessionGate>)
