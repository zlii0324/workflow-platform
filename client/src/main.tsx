import {RequiredMark} from './RequiredMark.tsx'
import {fieldLabel} from './inputModel.ts'
import {Fragment,useEffect,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {Play,Plus,Trash2,ChevronRight,Search,RefreshCw,Database,Code2,Braces,Workflow,Layers3,CircleAlert,Pencil,LogOut,CircleUserRound,Cloud,CloudOff,PanelLeftClose,PanelLeftOpen,Activity} from 'lucide-react'
import {kinds,key,ref,pretty,isLocal,type Kind,type Spec,type Meta,type Ref,type Schema} from './model.ts'
import {Editor} from './Editor.tsx'
import {CategoryFilter} from './CategoryFilter.tsx'
import {CategoryManager} from './CategoryManager.tsx'
import {categoryName,categoryOptions,groupByCategory,matchesResource,type Catalog} from './categories.ts'
import {AiSettingsButton} from './AiSettings.tsx'
import {OpenCodeButton} from './OpenCode.tsx'
import {PlatformAI} from './PlatformAI.tsx'
import {Run} from './Run.tsx'
import {ListenerButton,Residents,useResidents} from './Resident.tsx'
import {GraphPreview} from './Canvas.tsx'
import {ResizeHandle} from './ResizeHandle.tsx'
import {BatchUploadButton,UploadButton,SharedLibrary} from './Sharing.tsx'
import {SessionGate,useSession} from './session.tsx'
import {LocalSettingsButton} from './LocalSettings.tsx'
import {confirmAction} from './confirm.ts'
import './theme.css'

const icons={step:Code2,workflow:Workflow,assistant:Layers3}
const options:Kind[]=['assistant','workflow','step']
function Icon({kind}:{kind:Kind}){
  const Glyph=icons[kind]
  return <span className={'icon '+kind}><Glyph size={19}/></span>
}
function Parameters({schema,label}:{schema:Schema,label:string}){
  return <div className="params"><h4>{label}</h4>
    {Object.entries(schema.properties??{}).map(([name,p])=>
      <div className="param" key={name}><strong>{name}{schema.required?.includes(name)&&<RequiredMark/>}</strong><code>{fieldLabel(p)}</code><span>{p.description}</span></div>)}
    {!Object.keys(schema.properties??{}).length&&<p>无{label}</p>}
  </div>
}
function Detail({spec,library,open,revise,goShared,onResidentStarted,remove}:{remove?:()=>void,onResidentStarted:()=>void,goShared:(id:string)=>void,spec:Spec,library:Meta[],open:(r:Ref)=>void,revise:()=>void}){
  const metadata=library.find(it=>key(it)===key(spec))
  const local=isLocal(metadata)
  // Imported definitions are signed. Their local grouping may have been removed.
  const category=categoryName(metadata?metadata.category:spec.category)
  const [run,setRun]=useState(false),[view,setView]=useState(false)
  return <section>
    <header className="detail"><Icon kind={spec.kind}/><h2>{spec.name}</h2><div className="grow"/>
      {local&&<button onClick={revise}><Pencil/>编辑</button>}
      <button onClick={()=>setView(!view)}><Braces/>{view?'返回详情':'查看定义'}</button>
      {local&&<UploadButton spec={spec} onShared={goShared}/>}
      {local&&spec.kind==='assistant'&&<ListenerButton spec={spec} onResidentStarted={onResidentStarted}/>}
      <button className="primary" onClick={()=>setRun(true)}><Play/>{spec.nodes?.some(n=>n.loop?.count===0)?'启动循环':'本机运行'}</button>
      <button className="remove-resource" disabled={!remove} onClick={remove}
        title={'从本机删除「'+spec.name+'」'}><Trash2/>删除</button></header>
    {!local&&<div className="notice"><CircleAlert/>已导入 · 只读。运行时自动检查执行许可。</div>}
    {view?<pre>{pretty(spec)}</pre>:<>
      <div className="sheet overview"><h3>{kinds[spec.kind]}说明
        {category&&<span className="category-badge" title={category}>{category}</span>}</h3><p>{spec.description}</p>
        <h4>使用场景</h4>{spec.scenarios.map((s,i)=><p key={i}>{s}</p>)}</div>
      {spec.kind==='step'?<div className="sheet"><h3><Code2/>Python 源码</h3><pre className="source-code">{spec.code}</pre></div>:
        <GraphPreview spec={spec} library={library} onOpen={open}/>}
      <div className="sheet columns"><Parameters schema={spec.input_schema} label="输入参数"/><Parameters schema={spec.output_schema} label="输出参数"/></div>

    </>}
    {run&&<Run onResidentStarted={onResidentStarted} spec={spec} local={local} close={()=>setRun(false)}/>}
  </section>
}

function Workspace(){
  const {user,call,logout,running,leaving,refreshCatalog}=useSession()
  const [items,setItems]=useState<Meta[]>([]),[item,setItem]=useState<Spec>(),[filter,menu]=useState<Kind>('assistant')
  const [search,query]=useState(''),[editor,edit]=useState<Kind|'revision'>(),[error,fail]=useState(''),[loading,busy]=useState(true)
  const [category,setCategory]=useState(''),[savedCategories,setSavedCategories]=useState<string[]>([])
  const [folded,setFolded]=useState(new Set<string>())
  const [removing,setRemoving]=useState(false),[removeError,setRemoveError]=useState('')
  const [shared,goShared]=useState<string>()
  const [resident,showResidents]=useState(false)
  const [aiPrompt,setPrompt]=useState<string>()
  const [collapsed,collapse]=useState(false),[notice,notify]=useState('')
  const jobs=useResidents(notify)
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
  const names=categoryOptions(items,savedCategories)
  const groups=groupByCategory(items.filter(it=>it.kind===filter),names)
  const foldKey=(name:string)=>filter+':'+name
  function fold(name:string,collapse:boolean){
    setFolded(old=>{
      const next=new Set(old)
      if(collapse)next.add(foldKey(name))
      else next.delete(foldKey(name))
      return next
    })
  }
  const visible=groups.filter(([name])=>!category||name===category)
    .map(([name,rows])=>({name,rows:rows.filter(row=>matchesResource(row,search))}))
    .filter(group=>group.rows.length)
  const selected=items.find(row=>item&&key(item)===key(row))
  const detail=(!category||categoryName(selected?.category)===category)?item:undefined
  const canRemove=selected&&matchesResource(selected,search)&&!folded.has(foldKey(categoryName(selected.category)))&&!loading&&!running&&!leaving
  function selectCategory(name:string){
    setCategory(name)
    fold(name,false)
    if(!name||categoryName(selected?.category)===name)return
    const rows=groups.find(([label])=>label===name)?.[1]
    const first=rows?.find(row=>matchesResource(row,search))??rows?.[0]
    if(first)void open(first)
  }
  async function open(r:Meta){
    const token=++seq.current
    menu(r.kind);setItem(undefined);busy(true);fail('');setRemoveError('')
    try{const s=await call<Spec>('get',ref(r));if(token===seq.current)setItem(s)}
    catch(e){if(token===seq.current)fail(String(e))}
    finally{if(token===seq.current)busy(false)}
  }
  async function reload(select?:Ref,scope=filter){
    const token=++seq.current;catalogSeq.current++;busy(true);fail('')
    try{
      const target=select??(item?.kind===scope?item:undefined)
      if(select||item?.kind!==scope)setItem(undefined)
      const result=await call<Catalog & {detail?:Spec;error?:string}>('browse',
        {kind:scope,...(target?ref(target):{})})
      if(token!==seq.current)return
      const labels=result.categories??categoryOptions(result.items)
      setItems(result.items);setSavedCategories(labels);setItem(result.detail);setRemoveError('')
      const row=result.items.find(r=>r.uuid===result.detail?.uuid)
      if(!labels.includes(category)||select&&categoryName(row?.category)!==category)setCategory('')
      if(select&&row)setFolded(old=>{
        const next=new Set(old);next.delete(row.kind+':'+categoryName(row.category));return next
      })
      if(result.error)fail(result.error)
    }catch(e){if(token===seq.current)fail(String(e))}
    finally{if(token===seq.current)busy(false)}
  }
  function categoriesChanged(catalog:Catalog,name:string,created:boolean){
    ++seq.current
    setItems(catalog.items);setSavedCategories(catalog.categories)
    setRemoveError('');fail('');busy(false)
    if(created){
      setCategory(name);query('')
      notify('已新增分类「'+name+'」')
    }else{
      if(category===name)setCategory('')
      setFolded(old=>new Set([...old].filter(k=>k.slice(k.indexOf(':')+1)!==name)))
      const updated=catalog.items.find(row=>row.uuid===item?.uuid)
      if(item&&updated&&key(updated)!==key(item))void open(updated)
      notify('已删除分类「'+name+'」，资源已保留')
    }
  }
  async function removeSelected(row:Meta){
    if(loading||removing||running||leaving)return
    setRemoveError('')
    if(jobs.active.some(job=>job.uuid===row.uuid||job.step?.uuid===row.uuid)){
      setRemoveError('该资源正在运行，请先在「长期运行助手」中停止。')
      return
    }
    const title='删除'+kinds[row.kind]+'「'+row.name+'」？'
    const impact=isLocal(row)?'本机删除后无法撤销。':'只移除本机下载的资源。'
    if(!await confirmAction(title,impact+'共享库中的版本和其他资源会保留。','确认删除',true))return
    setRemoving(true)
    try{
      await call('resourceDelete',ref(row))
      const next=visible.flatMap(g=>g.rows).find(other=>other.uuid!==row.uuid)
      setItem(undefined)
      await reload(next,filter)
      notify('已从本机删除「'+row.name+'」')
    }catch(e){setRemoveError(e instanceof Error?e.message:String(e))}
    finally{setRemoving(false)}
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
      }catch(e){if(mounted&&token===catalogSeq.current)fail('资源列表刷新失败 · '+String(e))}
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
  function leaveLibrary(){
    ++seq.current
    ++catalogSeq.current
    busy(false);fail('')
  }
  function showRunning(){
    leaveLibrary();goShared(undefined);showResidents(true);void jobs.refresh()
  }
  function showShared(id:string){
    leaveLibrary();showResidents(false);goShared(id)
  }
  function showLibrary(kind:Kind,select?:Ref){
    showResidents(false);goShared(undefined);menu(kind);query('')
    if(!select||kind!==filter||resident||shared!==undefined)setCategory('')
    // A previous category's browse may still be pending, including at login.
    if(select||loading||error||editor||resident||shared!==undefined||item?.kind!==kind)void reload(select,kind)
  }
  function openRelated(r:Ref){
    const related=items.find(it=>it.uuid===r.uuid)
    if(!related)return notify('该关联资源无法在本机单独打开。')
    query('');setCategory('');void open(related)
  }
  function closeEditor(saved?:Meta){
    edit(undefined);setPrompt(undefined)
    if(saved)showLibrary(saved.kind,saved)
    else if(!item||!items.some(row=>key(row)===key(item)))void reload()
  }
  const name=kinds[filter]+'库'
  return <div className={'app'+(collapsed?' collapsed':'')} inert={removing}>
    {removing&&<div className="status-note" role="status">正在从本机删除…</div>}
    {jobs.failure&&<div className="status-note error" role="alert">{jobs.failure}<button onClick={jobs.dismiss}>关闭</button></div>}
    {notice&&!jobs.failure&&<div className="status-note" role="status">{notice}</div>}
    {editor&&error&&<div className="status-note error" role="alert">{error}<button onClick={()=>window.dispatchEvent(new Event('workflow:refresh'))}>重试</button></div>}
    <nav aria-label="工作区导航"><div className="brand"><img src="./twin-flow.svg" width="28" height="28" alt=""/><span>工作流平台</span>
      <button className="collapse-nav" aria-expanded={!collapsed} aria-label={collapsed?'展开导航':'折叠导航'} title={collapsed?'展开导航':'折叠导航'} onClick={()=>collapse(!collapsed)}>{collapsed?<PanelLeftOpen/>:<PanelLeftClose/>}</button></div>
      <PlatformAI disabled={running||leaving} onCreate={(kind,prompt)=>navigate(()=>{
        leaveLibrary();showResidents(false);goShared(undefined);menu(kind);query('');setCategory('')
        if(item?.kind!==kind)setItem(undefined)
        setPrompt(prompt);edit(kind)
      })} onResidents={()=>navigate(showRunning)}/>
      <small>本地工作区</small>
      <button title="长期运行助手" aria-label="长期运行助手" aria-description={'活跃任务 '+jobs.active.length+' 个'}
        className={'resident-link'+(resident?' active':'')} disabled={running||leaving} aria-current={resident?'page':undefined}
        onClick={()=>navigate(showRunning)}>
        <Activity/><span className="grow">长期运行助手</span><small className={jobs.active.length?'resident-count':''}>{jobs.active.length}</small>
      </button>
      {options.map(kind=>{
        const Glyph=icons[kind],active=!resident&&shared===undefined&&filter===kind,title=kinds[kind]+'库'
        return <button disabled={running||leaving} title={title} aria-label={title} aria-current={active?'page':undefined}
          className={active?'active':''} key={kind} onClick={()=>navigate(()=>showLibrary(kind))}>
          <Glyph/><span className="grow">{title}</span><small>{items.filter(i=>i.kind===kind).length}</small>
        </button>
      })}
      <small>服务器</small>
      <button title="共享库" disabled={running||leaving} aria-current={shared!==undefined?'page':undefined} className={shared!==undefined?'active':''} onClick={()=>navigate(()=>showShared(''))}><Cloud/>共享库</button>
      {user.admin&&<button title="管理后台" disabled={running||leaving||user.offline} onClick={()=>call('admin').catch(e=>window.alert(String(e)))}><Database/>管理后台</button>}
      <div className="grow"/>
      <OpenCodeButton disabled={running||leaving}/>
      <AiSettingsButton disabled={running||leaving}/>
      <LocalSettingsButton scope={user.admin&&!user.offline&&!editor?'admin':'cli'} disabled={running||leaving}
        onApplied={()=>notify('本机配置已保存并生效')}/>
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
    {resident?<Residents jobs={jobs} openLibrary={()=>showLibrary('assistant')}/>:
      editor?<Editor key={editor+String(aiPrompt)} aiPrompt={aiPrompt} initialCategory={category} categories={names} beforeLeave={beforeLeave} kind={editor==='revision'?item!.kind:editor} base={editor==='revision'?item:undefined} library={items} done={closeEditor} cancel={()=>closeEditor()}/>:shared!==undefined?
      <SharedLibrary focusId={shared||undefined} onDownloaded={r=>showLibrary(r.kind,r)}/>:<>
      <aside><header><h2 className="grow">{name}</h2>
        <BatchUploadButton items={visible.flatMap(group=>group.rows.filter(isLocal))}
          disabled={loading||running||leaving||!!user.offline} onShared={showShared}/>
        <button disabled={loading} title="刷新" onClick={()=>reload()}><RefreshCw/></button></header>
        <div className="search"><Search size={15}/><input aria-label="搜索本地资源" placeholder="搜索名称、分类、标签或描述" value={search} onChange={e=>{
          query(e.target.value)
          if(e.target.value.trim())setFolded(old=>new Set([...old].filter(k=>!k.startsWith(filter+':'))))
        }}/></div>
        <div className="category-bar">
          <CategoryFilter groups={groups} value={category} onChange={selectCategory} disabled={loading}/>
          <CategoryManager names={names} items={items} changed={categoriesChanged} disabled={loading||running||leaving||!!error}/>
        </div>
        <div className="create"><button disabled={loading||running||leaving} className="primary" onClick={()=>edit(filter)}><Plus/>新增{kinds[filter]}</button></div>
        <div className="list" ref={listBox}>{visible.map(({name,rows})=>{
          const closed=folded.has(foldKey(name))
          return <Fragment key={name}>
          {name&&<h3 className="category-heading">
            <button aria-expanded={!closed} onClick={()=>fold(name,!closed)} title={name}>
              <ChevronRight/><span>{name}</span><small>{rows.length}</small>
            </button>
          </h3>}
          {!closed&&rows.map(it=><button key={key(it)} disabled={loading} className={item&&key(item)===key(it)?'selected':''} onClick={()=>open(it)}>
            <Icon kind={it.kind}/><span className="grow"><strong title={it.name}>{it.name}</strong>
              <p title={it.description}>{!isLocal(it)&&'导入只读 · '}{it.description}</p></span></button>)}
        </Fragment>})}
          {!visible.length&&!error&&(loading?<div role="status" className="skeleton">读取资源列表…</div>:<>
            <p>{search?'没有匹配的资源':category?'此分类中暂无资源':'暂无资源'}</p>
            {search&&<button onClick={()=>query('')}>清空搜索</button>}
          </>)}</div>
      </aside>
      <ResizeHandle panel="library"/>
      <main>{error&&<div className="error" role="alert">LOCAL_LIBRARY · {error} <button onClick={()=>reload()}>重新加载</button></div>}
        {detail&&removeError&&<div className="error" role="alert">{removeError}</div>}
        {detail?<Detail onResidentStarted={showRunning} key={key(detail)} goShared={showShared} spec={detail}
          remove={canRemove?()=>removeSelected(selected):undefined} revise={()=>{leaveLibrary();edit('revision')}} library={items} open={openRelated}/>:loading?<div className="skeleton" role="status">正在读取本地资源…</div>:!error&&
          <div className="empty">
            <h2>{category?'「'+category+'」中暂无'+kinds[filter]:name+'暂无资源'}</h2>
            <p>点击左侧「新增{kinds[filter]}」开始创建。</p>
          </div>}
      </main>
    </>}
  </div>
}
createRoot(document.getElementById('root')!).render(<SessionGate><Workspace/></SessionGate>)
