import {fieldLabel} from './inputModel.ts'
import {useEffect,useRef,useState,type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {CheckCircle2,ChevronDown,CloudDownload,CloudUpload,Code2,Layers3,RefreshCw,Search,Share2,Workflow,X} from 'lucide-react'
import {key,kinds,pretty,ref,type Kind,type Meta,type Ref,type Schema,type Spec} from './model.ts'
import {categoryName,categoryOptions} from './categories.ts'
import {useSession} from './session.tsx'
import './sharing.css'

type Check=Ref & {
  kind:Kind;name:string;hash:string;root:boolean;spec:Spec
  status:'missing'|'reuse'|'conflict'|'forbidden'
}
type Uploaded={id:string;uploaded:number;reused:number}
type RemoteItem=Meta & {
  id:string;review:string;owned:boolean;owner_name:string;downloaded:boolean;high_risk?:boolean
  category?:string;tags?:string[];scenarios?:string[];input_schema?:Schema;output_schema?:Schema
}
type Department={id:string;name:string;parent_id:string|null}
type Person={id:string;login:string;display_name:string;employee_no:string|null;department_id?:string}
type Matches={items:Person[];has_more:boolean}
type Path={path:string;name:string;version:string;owned:boolean;granted:boolean;status:string;review:string}
type Access={recipients:Person[];paths:Path[];departments?:Department[]}
const badges={missing:'需要上传',reuse:'复用已有版本',conflict:'内容冲突',forbidden:'无权分发'}
const reviews:Record<string,string>={pending:'待审核',approved:'已通过',rejected:'已驳回',restricted:'不可见'}
const icons={step:Code2,workflow:Workflow,assistant:Layers3}
const message=(e:unknown)=>e instanceof Error?e.message:'请求失败，请稍后重试。'
const available=(r:{review:string;status?:string})=>r.review==='approved'&&r.status==='ready'
function state(r:{review:string;status?:string}){
  if(r.status==='restricted')return '受限'
  if(r.status!=='ready')return '已停用'
  return reviews[r.review]||'未审核'
}
function toggled(list:string[],value:string){
  return list.includes(value)?list.filter(x=>x!==value):[...list,value]
}

// A newly drawn confirmation must not accept the initiating double-click.
function useReviewDelay(value:unknown){
  const [ready,enable]=useState<unknown>()
  useEffect(()=>{
    const timer=window.setTimeout(()=>enable(value),300)
    return ()=>window.clearTimeout(timer)
  },[value])
  return !!value&&value===ready
}
function Dialog({title,busy,close,children}:{title:string;busy:boolean;close:()=>void;children:ReactNode}){
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{dialog.current?.showModal()},[])
  return createPortal(<dialog className="sharing-dialog" aria-label={title} ref={dialog}
    onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <header aria-busy={busy}><h2 className="grow">{title}</h2><button disabled={busy} onClick={close} aria-label="关闭"><X/></button></header>
    {children}
  </dialog>,document.body)
}

function Preview({item}:{item:Check}){
  const [expanded,setExpanded]=useState(false)
  const {code,...config}=item.spec
  return <details className="transfer-preview" onToggle={e=>setExpanded(e.currentTarget.open)}>
    <summary>{code?'查看代码与配置':'查看配置与引用'}</summary>
    {expanded&&code&&<pre className="source-code">{code}</pre>}
    {expanded&&<pre>{pretty(config)}</pre>}
    <p>内容摘要　{item.hash}</p>
  </details>
}

type UploadProps={spec:Spec;onShared?:(id:string)=>void}
export function UploadButton(props:UploadProps){
  const [open,setOpen]=useState(false)
  return <>
    <button onClick={()=>setOpen(true)}><CloudUpload/>上传到服务器</button>
    {open&&<UploadDialog roots={[props.spec]} onShared={props.onShared} close={()=>setOpen(false)}/>}
  </>
}
export function BatchUploadButton({items,disabled,onShared}:{items:Meta[];disabled:boolean;onShared:(id:string)=>void}){
  // Freeze the filtered list while a refresh or external save can change the catalog.
  const [snapshot,setSnapshot]=useState<Meta[]>()
  const [selected,choose]=useState(new Set<string>())
  const [roots,review]=useState<Meta[]>()
  function close(){
    setSnapshot(undefined);choose(new Set());review(undefined)
  }
  if(!snapshot&&items.length<2)return null
  return <>
    <button className="batch-upload" disabled={disabled} onClick={()=>setSnapshot(items)}><CloudUpload/>批量上传</button>
    {roots?<UploadDialog roots={roots} onShared={onShared} close={close}/>:snapshot&&
      <Dialog title="批量上传" busy={false} close={close}>
        <p>只列出当前筛选范围内可上传的{kinds[snapshot[0].kind]}。下一步会检查所选资源和依赖。</p>
        <label className="transfer-row transfer-select-all">
          <input type="checkbox" aria-label="全选当前列表" checked={selected.size===snapshot.length}
            ref={el=>{if(el)el.indeterminate=selected.size>0&&selected.size<snapshot.length}}
            onChange={e=>choose(new Set(e.target.checked?snapshot.map(key):[]))}/>
          全选当前列表<small aria-live="polite">已选 {selected.size} / {snapshot.length}</small>
        </label>
        <div className="transfer-items">{snapshot.map(item=>
          <label className="transfer-row transfer-item" key={key(item)}>
            <input type="checkbox" checked={selected.has(key(item))} onChange={e=>{
              const next=new Set(selected)
              if(e.target.checked)next.add(key(item))
              else next.delete(key(item))
              choose(next)
            }}/>
            <span className="grow">{item.name}</span>
            {categoryName(item.category)&&<span className="transfer-category">{categoryName(item.category)}</span>}
            <code>v{item.version}</code>
          </label>)}</div>
        <footer><button onClick={close}>取消</button>
          <button className="primary" disabled={!selected.size}
            onClick={()=>review(snapshot.filter(item=>selected.has(key(item))))}>检查所选资源</button></footer>
      </Dialog>}
  </>
}
type UploadPlan={root:Meta;missing:Check[]}
function UploadDialog({roots,close,onShared}:{roots:Meta[];close:()=>void;onShared?:UploadProps['onShared']}){
  const {call}=useSession()
  const [plans,setPlans]=useState<UploadPlan[]>([]),[progress,setProgress]=useState('')
  const closed=useRef(false)
  const [items,setItems]=useState<Check[]>([]),[consent,setConsent]=useState(false)
  const [chosen,choose]=useState(new Set<string>()),[done,finish]=useState<Uploaded>()
  const [busy,setBusy]=useState<'checking'|'uploading'|''>('checking'),[error,fail]=useState('')
  const required=items.filter(x=>x.status==='missing')
  const dependencies=required.filter(x=>!x.root).map(key)
  const blocked=items.some(x=>x.status==='forbidden'||x.status==='conflict')
  const complete=dependencies.every(id=>chosen.has(id))
  function selectDependencies(next:Set<string>){
    choose(next)
    setConsent(false)
  }
  async function check(){
    fail('');selectDependencies(new Set());setBusy('checking');setItems([])
    try{
      const unique=new Map<string,Check>(),batch:UploadPlan[]=[]
      for(const root of roots){
        if(closed.current)return
        if(roots.length>1)setProgress((batch.length+1)+' / '+roots.length)
        const {items}=await call<{items:Check[]}>('preflight',ref(root))
        if(!items.some(x=>x.root&&key(x)===key(root)))throw Error('未找到所选版本，请重新检查。')
        for(const item of items){
          const previous=unique.get(key(item))
          if(previous&&(previous.hash!==item.hash||previous.status!==item.status))throw Error('依赖状态已变更，请重新检查。')
          unique.set(key(item),item)
        }
        batch.push({root,missing:items.filter(item=>item.status==='missing')})
      }
      setPlans(batch);setItems([...unique.values()])
    }catch(e){fail(message(e))}
    finally{setBusy('')}
  }
  useEffect(()=>{void check();return ()=>{closed.current=true}},[])
  async function upload(){
    if(busy||!required.length||!complete||!consent||blocked)return
    setBusy('uploading');fail('')
    let uploaded=0,id='',completed=0
    try{
      // Each root keeps its own reviewed dependency hashes. The server reuses
      // shared dependencies already uploaded by an earlier root in this batch.
      for(const {root,missing} of plans){
        if(closed.current)return
        if(roots.length>1)setProgress((completed+1)+' / '+roots.length)
        if(missing.length){
          const selected=missing.map(x=>({...ref(x),hash:x.hash}))
          const result=await call<Uploaded>('upload',{...ref(root),selected})
          uploaded+=result.uploaded;id=result.id
        }
        completed++
      }
      finish({id,uploaded,reused:items.length-uploaded})
    }catch(e){
      fail((roots.length>1?'已处理 '+completed+' / '+roots.length+' 项，在「'+plans[completed].root.name+'」处停止。':'')+message(e))
      setConsent(false);setItems([])
    }
    finally{setBusy('')}
  }
  return <Dialog title={done?'上传完成':'上传到服务器'} busy={busy==='uploading'} close={close}>
    <h3>{roots.length>1?'已选 '+roots.length+' 个'+kinds[roots[0].kind]:<>{roots[0].name} <code>v{roots[0].version}</code></>}</h3>
    {done?<div className="transfer-success" role="status">
      <CheckCircle2/>已上传 {done.uploaded} 个版本，复用 {done.reused} 个版本。新版本通过管理员审核后，可在共享库中授权。
    </div>:<>
      {busy==='checking'&&<div className="skeleton" role="status">正在检查所选版本及其引用… {progress}</div>}
      {items.length>0&&<>
        <p>共 {items.length} 个版本，需上传 {required.length} 个。已有版本自动复用，后台按同名分类归组。</p>
        {dependencies.length>0&&<label className="transfer-row transfer-select-all">
          <input type="checkbox" aria-label="全选缺失依赖" disabled={!!busy||blocked} checked={complete}
            ref={el=>{if(el)el.indeterminate=chosen.size>0&&!complete}}
            onChange={e=>selectDependencies(new Set(e.target.checked?dependencies:[]))}/>
          全选缺失依赖
          <small aria-live="polite">已选 {chosen.size} / {dependencies.length}</small>
        </label>}
        <div className="transfer-items upload-items">
          {items.map(x=><div key={key(x)} className="transfer-item">
            <label className="transfer-row">
              {x.status==='missing'&&<input type="checkbox" checked={x.root||chosen.has(key(x))} disabled={x.root||!!busy||blocked}
                onChange={e=>{
                  const next=new Set(chosen)
                  if(e.target.checked)next.add(key(x))
                  else next.delete(key(x))
                  selectDependencies(next)
                }}/>}
              <span className="grow">{x.root?'所选':''}{kinds[x.kind]} · {x.name}</span>
              {categoryName(x.spec.category)&&<span className="transfer-category">{categoryName(x.spec.category)}</span>}
              <code>v{x.version}</code><span className={'transfer-badge '+x.status}>{badges[x.status]}</span>
            </label>
            <Preview item={x}/>
          </div>)}
        </div>
        {blocked?<div className="error" role="alert">存在冲突或无权分发的版本，本次无法上传。请先创建新版本或联系所有者。</div>:
          !required.length?<p>服务器已保存相同版本，无需重复上传。</p>:<>
            <div className="notice">请核对源码与固定参数中的密钥、本机路径和敏感信息。仅提交选中版本的定义与代码，不包含本机环境、运行日志和业务文件。</div>
            <label className="transfer-row"><input type="checkbox" disabled={!!busy||!complete} checked={consent} onChange={e=>setConsent(e.target.checked)}/>
              我已核对上传内容，确认将选中的版本提交至服务器。</label>
            {!complete&&<p>请勾选全部必需的依赖，或取消并保留本地版本。</p>}
          </>}
      </>}
      {error&&<div className="error" role="alert">{error}</div>}
    </>}
    <footer>
      <button onClick={close} disabled={busy==='uploading'}>{done?'完成':'关闭'}</button>
      {done&&onShared&&<button className="primary" onClick={()=>{close();onShared(done.id)}}>前往共享库</button>}
      {!done&&(error||blocked)&&<button onClick={check} disabled={!!busy}><RefreshCw/>重新检查</button>}
      {!done&&!blocked&&required.length>0&&<button className="primary" onClick={upload} disabled={!!busy||!consent||!complete}>
        <CloudUpload/>{busy==='uploading'?'上传中… '+progress:'确认上传'}</button>}
    </footer>
  </Dialog>
}

type Change={kind:'share'|'delegate';revoke:boolean;ids:string[];labels:string[]}
function AccessDialog({item,close}:{item:RemoteItem;close:()=>void}){
  const {call}=useSession()
  const [access,setAccess]=useState<Access>(),[busy,setBusy]=useState(true)
  const [error,fail]=useState(''),[info,inform]=useState('')
  const [query,search]=useState(''),[people,setPeople]=useState<Person[]>()
  const [primary,setPrimary]=useState(''),[secondary,setSecondary]=useState('')
  const [offset,setOffset]=useState(0),[more,setMore]=useState(false)
  const departments=access?.departments??[]
  const children=departments.filter(d=>d.parent_id===primary)
  const personLabel=(p:Person)=>{
    const dept=departments.find(d=>d.id===p.department_id)
    const top=departments.find(d=>d.id===dept?.parent_id)
    const path=[top?.name,dept?.name].filter(Boolean).join(' / ')
    return [p.display_name,p.login,p.employee_no,path].filter(Boolean).join(' · ')
  }
  const [chosen,choose]=useState<string[]>([]),[paths,select]=useState<string[]>([])
  const [change,confirm]=useState<Change>()
  const reviewed=useReviewDelay(change)
  const [tab,selectTab]=useState(item.owned?'people':'paths')
  const ready=available(item)
  function begin(){setBusy(true);fail('');inform('')}
  async function load(){
    begin()
    try{setAccess(await call<Access>('access',{id:item.id}))}
    catch(e){fail(message(e))}
    finally{setBusy(false)}
  }
  useEffect(()=>{void load()},[])
  function clearResults(){
    setPeople(undefined);choose([]);setOffset(0);setMore(false);inform('');fail('')
  }
  async function find(offset=0){
    if(busy||!query.trim()&&!primary)return
    clearResults();begin()
    try{
      if(primary){
        const result=await call<Matches>('recipients',{id:item.id,query:{
          department_id:secondary||primary,search:query.trim(),offset
        }})
        setPeople(result.items);setMore(result.has_more);setOffset(offset)
      }else setPeople(await call<Person[]>('recipients',{id:item.id,query:query.trim()}))
    }catch(e){fail(message(e))}
    finally{setBusy(false)}
  }
  function askUsers(selected:Person[],revoke=false){
    fail('');inform('')
    confirm({kind:'share',revoke,ids:selected.map(p=>p.id),labels:selected.map(personLabel)})
  }
  function askPaths(revoke:boolean){
    const selected=access!.paths.filter(p=>p.owned&&paths.includes(p.path)&&p.granted===revoke)
    fail('');inform('')
    confirm({kind:'delegate',revoke,ids:selected.map(p=>p.path),labels:selected.map(p=>p.name+' · v'+p.version+' · '+p.path)})
  }
  async function apply(){
    if(!reviewed||!change?.ids.length||busy)return
    begin()
    const {kind,revoke,ids}=change
    try{
      const args=kind==='share'?{user_ids:ids}:{paths:ids}
      setAccess(await call<Access>(kind,{id:item.id,revoke,...args}))
      inform((revoke?'已撤销':'已授权')+' '+ids.length+(kind==='share'?' 位用户':' 条依赖路径'))
      confirm(undefined);choose([]);select([]);setPeople(undefined);search('');setPrimary('');setSecondary('')
    }catch(e){fail(message(e))}
    finally{setBusy(false)}
  }
  const known=new Set(access?.recipients.map(p=>p.id))
  const options=people?.filter(p=>!known.has(p.id))??[]
  const selected=options.filter(p=>chosen.includes(p.id))
  const selectedPaths=access?.paths.filter(p=>p.owned&&paths.includes(p.path))??[]
  const peopleNote='授权仅授予所选人员，适用于该资源所有通过审核的版本。部门人员变动不会自动修改授权。撤销后无法再次获取，已下载的文件会保留。'
  const pathNote='依赖授权仅允许在当前版本的指定路径中调用，不授予单独浏览或再次共享的权限。'
  return <Dialog title={change?(change.revoke?'确认撤销授权':'确认授权'):'管理共享'} busy={busy} close={close}>
    <h3>{item.name} <code>v{item.version}</code></h3>
    {change?<>
      <div className="notice">{change.revoke?'将撤销':'将新增'} {change.ids.length} 项授权。{change.kind==='share'?peopleNote:pathNote}</div>
      <div className="transfer-items">{change.labels.map((label,i)=>
        <div className="transfer-item" key={change.ids[i]}>{label}</div>)}</div>
    </>:access&&<>
      {item.owned&&access.paths.length>0&&<div className="transfer-tabs">
        <button aria-pressed={tab==='people'} disabled={busy} onClick={()=>selectTab('people')}>共享对象 · {access.recipients.length}</button>
        <button aria-pressed={tab==='paths'} disabled={busy} onClick={()=>selectTab('paths')}>依赖授权 · {access.paths.length}</button>
      </div>}
      {tab==='people'&&item.owned?<div>
        <p>{peopleNote}</p>
        {!ready?<div className="notice">仅可从已通过审核、可用的版本新增共享对象。</div>:
          <form onSubmit={e=>{e.preventDefault();void find()}}>
            {departments.length>0&&<div className="transfer-row department-filters">
              <select aria-label="一级部门" value={primary} disabled={busy}
                onChange={e=>{setPrimary(e.target.value);setSecondary('');clearResults()}}>
                <option value="">全部一级部门</option>
                {departments.filter(d=>!d.parent_id).map(d=><option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
              <select aria-label="二级部门" value={secondary} disabled={busy||!children.length}
                onChange={e=>{setSecondary(e.target.value);clearResults()}}>
                <option value="">{primary?'含全部下属部门':'请先选择一级部门'}</option>
                {children.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </div>}
            <div className="transfer-row">
              <input className="grow" type="search" aria-label="查找用户" maxLength={4000} disabled={busy} value={query}
                placeholder={primary?'可选填姓名、账号或工号，留空列出部门成员':'姓名、账号或工号，多个工号用逗号或空格分隔'}
                onChange={e=>{search(e.target.value);clearResults()}}/>
              <button disabled={busy||!query.trim()&&!primary}><Search/>查找</button>
            </div>
          </form>}
        {people&&(offset>0||more)&&<div className="transfer-row transfer-pages">
          <span className="grow">第 {offset/100+1} 页 · 每页最多 100 人，翻页会清空勾选</span>
          <button disabled={busy||!offset} onClick={()=>void find(offset-100)}>上一页</button>
          <button disabled={busy||!more} onClick={()=>void find(offset+100)}>下一页</button>
        </div>}
        {people&&(people.length?<div className="transfer-matches">
          <div className="transfer-items">{people.map(p=><label className="transfer-row transfer-item" key={p.id}>
            <input type="checkbox" disabled={busy||known.has(p.id)} checked={known.has(p.id)||chosen.includes(p.id)}
              onChange={()=>choose(toggled(chosen,p.id))}/>
            <span className="grow">{personLabel(p)}</span>{known.has(p.id)&&<small>已共享</small>}
          </label>)}</div>
          <div className="transfer-row">
            <button disabled={busy||!options.length} onClick={()=>choose(chosen.length===options.length?[]:options.map(p=>p.id))}>
              {options.length&&chosen.length===options.length?'取消全选':'全选本页用户'}</button>
            <span className="grow"/>
            <button className="primary" disabled={busy||!selected.length} onClick={()=>askUsers(selected)}>共享给 {selected.length} 人</button>
          </div>
        </div>:<p>没有匹配的用户，请检查部门、账号或工号。</p>)}
        <h4>已共享给</h4>
        {!access.recipients.length?<p>尚未共享给其他用户。</p>:
          <div className="transfer-items">{access.recipients.map(p=><div className="transfer-row transfer-item" key={p.id}>
            <span className="grow">{personLabel(p)}</span>
            <button className="transfer-danger" disabled={busy} onClick={()=>askUsers([p],true)}>撤销</button>
          </div>)}</div>}
        {access.paths.some(p=>!p.granted)&&<p>部分路径尚未授权。接收者如无直接权限，需由依赖所有者在「依赖授权」中补充授权。</p>}
      </div>:<>
        <p>{pathNote}</p>
        {!access.paths.length?<p>该版本没有可管理的依赖路径。</p>:<>
          <div className="transfer-items">{access.paths.map(p=><label className="transfer-row transfer-item" key={p.path}>
            <input type="checkbox" disabled={busy||!p.owned||(!p.granted&&(!ready||!available(p)))} checked={paths.includes(p.path)}
              onChange={()=>select(toggled(paths,p.path))}/>
            <span className="grow">{p.name}{p.version&&' · v'+p.version}<small>{p.path} · {state(p)}{!p.owned&&' · 由依赖所有者管理'}</small></span>
            <span className={'transfer-badge '+(p.granted?'reuse':'')}>{p.granted?'已授权':'未授权'}</span>
          </label>)}</div>
          <div className="transfer-row">
            <button className="transfer-danger" disabled={busy||!selectedPaths.some(p=>p.granted)} onClick={()=>askPaths(true)}>撤销选中授权</button>
            <button className="primary" disabled={busy||!selectedPaths.some(p=>!p.granted)} onClick={()=>askPaths(false)}>授权选中路径</button>
          </div>
        </>}
      </>}
    </>}
    {busy&&<p role="status">正在处理…</p>}
    {info&&<p className="transfer-success" role="status">{info}</p>}
    {error&&<div className="error" role="alert">{error}</div>}
    <footer>
      {change?<><button disabled={busy} onClick={()=>{confirm(undefined);fail('')}}>返回</button>
        <button className={change.revoke?'transfer-danger':'primary'} disabled={busy||!reviewed} onClick={apply}>{change.revoke?'确认撤销':'确认授权'}</button>
      </>:<>
        {error&&!access&&<button onClick={load}>重试</button>}
        <button disabled={busy} onClick={close}>关闭</button>
      </>}
    </footer>
  </Dialog>
}

function Params({title,schema}:{title:string;schema?:Schema}){
  const values=Object.entries(schema?.properties??{})
  return <div className="params"><h4>{title}</h4>
    {values.length?values.map(([name,p])=><div key={name} className="param">
      <strong>{name}</strong><code>{fieldLabel(p)}</code>{schema?.required?.includes(name)&&<small>必填</small>}
      <span>{p.description}</span>{p.default!==undefined&&<span>默认值 {pretty(p.default)}</span>}
    </div>):<p>无{title}</p>}
  </div>
}
function DownloadDialog({item,close,done}:{item:RemoteItem;close:()=>void;done:()=>void}){
  const {call}=useSession()
  const [busy,setBusy]=useState(false),[error,fail]=useState('')
  const reviewed=useReviewDelay(item)
  async function download(){
    if(!reviewed||busy)return
    setBusy(true);fail('')
    try{
      await call('download',{id:item.id,...ref(item)})
      done()
    }catch(e){fail(message(e));setBusy(false)}
  }
  return <Dialog title="下载到本地库" busy={busy} close={close}>
    <h3>{item.name} <code>v{item.version}</code></h3>
    <p>发布者　{item.owner_name}</p>
    {item.high_risk&&<p>此版本或依赖包含高风险步骤，每次运行都需联网验证授权。</p>}
    <p>将校验并导入此资源和已授权依赖，清理本机不再使用的旧版本。下载不会自动执行脚本。</p>
    <div className="notice">脚本运行时可以访问本机数据。首次运行前请核对发布者、代码和所有依赖。</div>
    {error&&<div className="error" role="alert">{error}</div>}
    <footer><button disabled={busy} onClick={close}>取消</button>
      <button className="primary" disabled={busy||!reviewed} onClick={download}><CloudDownload/>{busy?'正在校验并导入…':'确认下载'}</button>
    </footer>
  </Dialog>
}

type LibraryProps={onDownloaded:(item:Ref & {kind:Kind})=>void;focusId?:string}
function category(item:RemoteItem){
  return categoryName(item.category)
}
type CardProps={
  item:RemoteItem;focused:boolean;search:(tag:string)=>void
  manage:(item:RemoteItem)=>void;download:(item:RemoteItem)=>void
}
function SharedCard({item,focused,search,manage,download}:CardProps){
  const [expanded,toggle]=useState(false)
  const Icon=icons[item.kind],ready=available(item)
  const meta=[kinds[item.kind],item.owned?'我上传的':item.owner_name,category(item)].filter(Boolean).join(' · ')
  const tags=item.tags??[]
  const badge=ready?'reuse':item.review==='pending'&&item.status==='ready'?'missing':'conflict'
  return <article className={'sheet transfer-card'+(focused?' transfer-focus':'')} data-expanded={expanded} aria-label={item.name}>
    <div className="transfer-heading">
      <span className={'icon '+item.kind}><Icon/></span>
      <div className="grow">
        <h3><span title={item.name}>{item.name}</span><code title={'v'+item.version}>v{item.version}</code></h3>
        <p title={meta}>{meta}</p>
      </div>
      <span className={'transfer-badge '+badge}>{state(item)}</span>
    </div>
    <p className="transfer-description">{item.description}</p>
    {(item.high_risk||item.downloaded||tags.length>0)&&<div className="transfer-row transfer-tags">
      {item.high_risk&&<span className="transfer-badge missing">高风险</span>}
      {item.downloaded&&<span className="transfer-badge">已在本地</span>}
      {(expanded?tags:tags.slice(0,2)).map(tag=>
        <button key={tag} title={tag} onClick={()=>search(tag)}><span>#{tag}</span></button>)}
      {!expanded&&tags.length>2&&<button aria-label="展开全部标签" onClick={()=>toggle(true)}>+{tags.length-2}</button>}
    </div>}
    <footer>
      <button className="transfer-toggle" aria-expanded={expanded} onClick={()=>toggle(!expanded)}>
        <ChevronDown/>{expanded?'收起详情':'场景与参数'}
      </button>
      {(item.owned||item.kind!=='step')&&<button onClick={()=>manage(item)}><Share2/>{item.owned?'管理共享':'依赖授权'}</button>}
      <button className="primary" disabled={!ready} onClick={()=>download(item)}>
        <CloudDownload/>{item.downloaded?'重新下载':'下载到本地'}</button>
    </footer>
    {expanded&&<div className="transfer-extra">
      {item.owned&&item.review==='pending'&&<p>请联系管理员审核该版本及依赖。</p>}
      {item.owned&&item.review==='rejected'&&<p>请在本地修订并上传新版本。</p>}
      {item.scenarios?.map((scene,i)=><p key={i}>{scene}</p>)}
      <Params title="输入参数" schema={item.input_schema}/>
      <Params title="输出参数" schema={item.output_schema}/>

    </div>}
  </article>
}
export function SharedLibrary({onDownloaded,focusId}:LibraryProps){
  const {call,user}=useSession()
  const [list,setList]=useState<RemoteItem[]>([]),[busy,setBusy]=useState(true),[error,fail]=useState('')
  const [query,search]=useState(''),[kind,filter]=useState(''),[scope,setScope]=useState(''),[group,groupBy]=useState('')
  const [page,goPage]=useState(1)
  const [access,manage]=useState<RemoteItem>(),[download,select]=useState<RemoteItem>()
  async function refresh(){
    setBusy(true);fail('')
    try{
      const rows=await call<RemoteItem[]>('library')
      setList(rows)
      if(group&&!rows.some(r=>category(r)===group))groupBy('')
    }catch(e){fail(message(e));setList([])}
    finally{setBusy(false)}
  }
  useEffect(()=>{void refresh()},[])
  useEffect(()=>goPage(1),[query,kind,scope,group])
  const terms=query.toLowerCase().trim().split(/\s+/)
  const visible=list.filter(item=>{
    if(kind&&kind!==item.kind||group&&group!==category(item))return false
    if(scope==='mine'&&!item.owned||scope==='others'&&item.owned||scope==='pending'&&item.review!=='pending')return false
    const haystack=[item.name,item.description,item.uuid,item.version,item.owner_name,category(item),...(item.tags??[]),...(item.scenarios??[])].join(' ').toLowerCase()
    return terms.every(term=>haystack.includes(term))
  })
  if(focusId)visible.sort((a,b)=>Number(b.id===focusId)-Number(a.id===focusId))
  const pages=Math.max(1,Math.ceil(visible.length/20)),activePage=Math.min(page,pages)
  const groups=categoryOptions(list)
  return <main className="sharing-library"><section>
    <header>
      <div className="grow">
        <div className="transfer-row"><h1>共享库</h1>
          {!busy&&!error&&<p role="status">共 {visible.length} 个资源</p>}
        </div>
        <p>仅显示每个资源的最新可见版本。新版本需通过管理员审核才能共享和下载。</p>
      </div>
      <button disabled={busy} onClick={refresh}><RefreshCw/>刷新</button>
    </header>
    <div className="transfer-row transfer-filters">
      <div className="search grow"><Search size={16}/><input type="search" aria-label="搜索共享库" placeholder="搜索名称、描述、标签或发布者"
        value={query} onChange={e=>search(e.target.value)}/></div>
      <select value={scope} aria-label="资源范围" onChange={e=>setScope(e.target.value)}>
        <option value="">全部可见</option><option value="mine">我上传的</option><option value="others">{user.admin?'他人上传':'共享给我'}</option><option value="pending">待审核</option>
      </select>
      <select value={kind} aria-label="资源类型" onChange={e=>filter(e.target.value)}>
        <option value="">全部类型</option>{Object.entries(kinds).map(([id,name])=><option key={id} value={id}>{name}</option>)}
      </select>
      {!!groups.length&&<select value={group} aria-label="资源分类" onChange={e=>groupBy(e.target.value)}>
        <option value="">全部分类</option>{groups.map(name=><option key={name} value={name}>{name}</option>)}
      </select>}
    </div>
    {error?<div className="error" role="alert">{user.offline?'当前离线，请恢复网络后重试。':error.includes('403')?'没有访问权限，请联系资源所有者。':'LIBRARY · '+error}<button onClick={refresh}>重试</button></div>:busy?<div role="status" className="skeleton">正在读取共享库…</div>:
      !visible.length?<div className="sheet"><p>{list.length?'没有匹配的资源，请调整筛选条件。':'暂无可见资源。可从本地资源详情选择上传，或请资源所有者向你共享。'}</p>{!!list.length&&<button onClick={()=>{filter('');setScope('');search('');groupBy('')}}>清空筛选</button>}</div>:
      <div className="transfer-grid">
        {visible.slice((activePage-1)*20,activePage*20).map(item=><SharedCard key={item.id} item={item} focused={item.id===focusId}
          search={search} manage={manage} download={select}/>)}
      </div>}
    {!busy&&!error&&pages>1&&<footer>第 {activePage} / {pages} 页
      <button disabled={activePage===1} onClick={()=>goPage(activePage-1)}>上一页</button>
      <button disabled={activePage===pages} onClick={()=>goPage(activePage+1)}>下一页</button>
    </footer>}
    {access&&<AccessDialog item={access} close={()=>manage(undefined)}/>}
    {download&&<DownloadDialog item={download} close={()=>select(undefined)} done={()=>{select(undefined);onDownloaded({...ref(download),kind:download.kind})}}/>}
  </section></main>
}
