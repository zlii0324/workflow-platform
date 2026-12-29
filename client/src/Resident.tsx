import {useEffect,useRef,useState} from 'react'
import {Activity,Play,RefreshCw,Search,X} from 'lucide-react'
import {Inputs,validateInputs} from './Inputs.tsx'
import {isLocal,key,kinds,ref,type Meta,type Ref,type Spec} from './model.ts'
import {useSession,type ResidentJob as Job} from './session.tsx'
import {confirmAction} from './confirm.ts'
import './resident.css'

type Member=Pick<Spec,'uuid'|'version'|'kind'|'name'|'capabilities'|'dependencies'>
type Entry=Ref & {name:string;job?:Job;available:boolean}
const statuses={starting:'启动中',running:'运行中',waiting:'等待确认',stopping:'停止中',stopped:'已停止',completed:'已完成',failed:'失败',idle:'未启动'}
const events:Record<string,string>={...statuses,preparing:'准备环境',step_success:'步骤完成',step_failed:'步骤失败',success:'已完成',timeout:'已超时',cancelled:'已取消',skipped:'已跳过',paused:'已暂停'}
const isActive=(job?:Job)=>!!job&&['starting','running','waiting','stopping'].includes(job.status)
const errorText=(e:unknown)=>e instanceof Error?e.message:'请求失败，请重试。'
const date=(at:number|string)=>new Date(at).toLocaleString('zh-CN',{hour12:false})
const scope='仅在客户端开启时运行。登录过期后已授权的任务可能继续运行。手动退出账号或退出应用会停止任务，下次登录不会自动重启。'
function duration(job:Job,now:number){
  const seconds=Math.max(0,Math.floor(((job.endedAt??(isActive(job)?now:job.updatedAt))-job.startedAt)/1000))
  return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(v=>String(v).padStart(2,'0')).join(':')
}

// Subscribe in the workspace, not the table. A delayed list reply must not
// roll back a newer event, even after navigating away from this page.
export function useResidents(){
  const {call}=useSession()
  const [items,set]=useState<Job[]>([]),[loading,busy]=useState(true),[error,fail]=useState('')
  const seq=useRef(0)
  async function refresh(){
    const token=++seq.current
    busy(true);fail('')
    try{
      const list=await call<Job[]>('residentList')
      if(seq.current===token)set(list)
    }catch(e){if(seq.current===token)fail(errorText(e))}
    finally{if(seq.current===token)busy(false)}
  }
  useEffect(()=>{
    const unsubscribe=window.workflow?.onResidents?.(list=>{
      ++seq.current;set(list);busy(false);fail('')
    })
    void refresh()
    return ()=>{++seq.current;unsubscribe?.()}
  },[])
  return {items,active:items.filter(isActive),loading,error,refresh}
}
function Badge({job}:{job?:Job}){
  const status=job?.status??'idle'
  return <span className="resident-state" data-status={status}>{statuses[status]}</span>
}
type BoardProps={
  jobs:ReturnType<typeof useResidents>;library:Meta[];loading:boolean;error:string
  reload:()=>Promise<void>;openLibrary:()=>void
}
export function Residents({jobs,library,loading,error,reload,openLibrary}:BoardProps){
  const {call}=useSession()
  const [query,search]=useState(''),[status,filter]=useState('all'),[page,move]=useState(1)
  const [now,tick]=useState(Date.now()),[detail,show]=useState(''),[start,edit]=useState<Entry>()
  const [pending,wait]=useState(''),[failure,fail]=useState(''),[restart,reopen]=useState<Entry>()
  const locked=useRef(false)
  const count=jobs.active.length
  useEffect(()=>{
    if(!count)return
    const timer=window.setInterval(()=>tick(Date.now()),1000)
    return ()=>window.clearInterval(timer)
  },[count])
  const entries=new Map<string,Entry>()
  for(const row of library)if(row.kind==='assistant'&&isLocal(row))
    entries.set(key(row),{...ref(row),name:row.name,available:!row.status||row.status==='ready'})
  for(const job of jobs.items){
    const id=key(job)
    entries.set(id,{...ref(job),name:job.name,available:entries.get(id)?.available??false,job})
  }
  useEffect(()=>{
    if(restart&&!jobs.loading&&!jobs.error&&!jobs.active.some(j=>j.uuid===restart.uuid)){
      edit(restart);reopen(undefined)
    }
  },[jobs.items,jobs.loading,jobs.error,restart])
  const rows=[...entries.values()].filter(({job,name,version})=>
    (status==='all'||(status==='active'?isActive(job):status===(job?.status??'idle')))&&
    [name,version,job?.step.name].some(v=>v?.toLowerCase().includes(query.trim().toLowerCase())))
    .sort((a,b)=>Number(isActive(b.job))-Number(isActive(a.job))||(b.job?.startedAt??0)-(a.job?.startedAt??0))
  const limit=20,pages=Math.max(1,Math.ceil(rows.length/limit)),current=Math.min(page,pages)
  const busy=loading||jobs.loading
  function refresh(){fail('');void reload();void jobs.refresh()}
  async function stop(row:Entry,again:boolean){
    if(locked.current)return
    locked.current=true
    try{
      if(!await confirmAction(again?'停止后重新配置助手？':'停止长期运行助手？',
        '将中断「'+row.name+'」v'+row.version+' 当前执行。已经写入的文件和外部操作不会撤销。'+
        (again?'停止后需重新填写参数并确认启动。取消重新配置不会恢复原任务。':''),
        again?'停止并重新配置':'确认停止'))return
      fail('');wait(key(row))
      await call<Job>('residentStop',ref(row))
      if(again)reopen(row)
      await jobs.refresh()
    }catch(e){fail(errorText(e))}
    finally{locked.current=false;wait('')}
  }
  const selected=entries.get(detail)
  return <main className="residents">
    <header>
      <h2><Activity size={20}/>长期运行助手</h2>
      <span className="grow" role="status">活跃 {count} / 5</span>
      <button type="button" disabled={busy} onClick={refresh}><RefreshCw/>{busy?'刷新中…':'刷新'}</button>
    </header>
    <p>每个本机助手只能同时运行一个版本。运行状态反映本机进程活动，外部服务是否正常需单独核实。</p>
    <div className="resident-filters">
      <div className="search"><Search size={16}/><input aria-label="搜索长期运行助手" placeholder="搜索助手、版本或监听步骤" type="search" value={query}
        onChange={e=>{search(e.target.value);move(1)}}/></div>
      <label>状态<select value={status} onChange={e=>{filter(e.target.value);move(1)}}>
        <option value="all">全部</option><option value="active">全部活跃任务</option>
        {Object.entries(statuses).map(([id,name])=><option key={id} value={id}>{name}</option>)}
      </select></label>
      <button disabled={!query&&status==='all'} onClick={()=>{search('');filter('all');move(1)}}>重置筛选</button>
    </div>
    {(failure||error||jobs.error)&&<div className="error" role="alert">
      <span className="grow">{failure?'RESIDENT_STOP · '+failure:error?'LOCAL_LIBRARY · '+error:'RESIDENT_LIST · '+jobs.error}</span>
      <button disabled={busy} onClick={refresh}>重新加载</button>
    </div>}
    {restart&&<div className="notice" role="status"><span className="grow">等待「{restart.name}」停止，随后可重新配置。</span>
      <button onClick={()=>reopen(undefined)}>取消重新配置</button></div>}
    {busy&&!entries.size?<div className="skeleton" role="status">读取助手和任务状态…</div>:
      !entries.size?(error||jobs.error?null:<div className="empty">
        <h3>暂无本机助手</h3><p>在助手库创建并保存包含监听脚本的助手。导入的只读助手不能长期运行。</p>
        <button onClick={openLibrary}>前往助手库</button>
      </div>):!rows.length?<div className="empty"><h3>没有匹配的助手</h3><p>请更换名称或重置状态筛选。</p>
        <button onClick={()=>{search('');filter('all');move(1)}}>清空条件</button></div>:<>
        <div className="resident-grid" tabIndex={0} role="region" aria-label="长期运行任务" aria-busy={busy}>
          <table><colgroup><col/><col style={{width:100}}/><col style={{width:104}}/><col/><col style={{width:120}}/><col/><col style={{width:176}}/></colgroup>
            <thead><tr>{['助手名称','版本','状态','监听步骤','已运行时长','最近状态','操作'].map(name=><th key={name}>{name}</th>)}</tr></thead>
            <tbody>{rows.slice((current-1)*limit,current*limit).map(row=>{
              const {job}=row,id=key(row),active=isActive(job)
              const blocked=!row.available?'版本不可用':!active&&jobs.active.some(j=>j.uuid===row.uuid)?'其他版本运行中':
                !active&&count>=5?'已达 5 个任务上限':''
              const event=job?.events[0]
              const last=job?.error||blocked||(event?event.name+' · '+(events[event.status]??event.status):'—')
              const disabled=!!pending||!!restart||job?.status==='stopping'
              return <tr key={id}>
                <th scope="row" title={row.name}>{row.name}</th><td title={'v'+row.version}>v{row.version}</td>
                <td><Badge job={job}/></td>
                <td title={job?.step.name}>{job?.step.name??'—'}</td>
                <td>{job?duration(job,now):'—'}</td>
                <td title={last}>{last}</td>
                <td><div className="resident-actions">
                  {active?<>
                    <button disabled={disabled} className="resident-stop" onClick={()=>stop(row,false)}>{pending===id?'停止中…':'停止'}</button>
                    <button disabled={disabled||!!blocked} onClick={()=>stop(row,true)}>重启</button>
                  </>:<button className="primary" disabled={disabled||!!blocked||!!jobs.error||busy}
                    title={blocked||undefined} onClick={()=>{fail('');edit(row)}}><Play/>{job?.status==='failed'?'重试':'启动'}</button>}
                  <button onClick={()=>show(id)}>详情</button>
                </div></td>
              </tr>
            })}</tbody>
          </table>
        </div>
        <footer>
          <span className="grow">共 {rows.length} 个版本 · 每页 {limit} 条</span>
          <button disabled={current===1} onClick={()=>move(current-1)}>上一页</button>{current} / {pages}
          <button disabled={current===pages} onClick={()=>move(current+1)}>下一页</button>
        </footer>
      </>}
    <p className="resident-scope">{scope}</p>
    {start&&<Start row={start} close={()=>edit(undefined)} started={()=>void jobs.refresh()}/>}
    {selected&&<Detail row={selected} now={now} close={()=>show('')}/>}
  </main>
}

type DialogProps={row:Entry;close:()=>void}
function Start({row,close,started}:DialogProps & {started:()=>void}){
  const {call}=useSession()
  const dialog=useRef<HTMLDialogElement>(null),lock=useRef(false)
  const [spec,setSpec]=useState<Spec>(),[members,setMembers]=useState<Member[]>([])
  const [step,choose]=useState(''),[raw,edit]=useState('{}'),[consent,check]=useState(false)
  const [dirty,touch]=useState(false),[busy,wait]=useState(false),[error,fail]=useState('')
  const steps=members.filter(item=>item.kind==='step')
  const selected=steps.find(item=>key(item)===step)
  async function load(){
    fail('');wait(true)
    try{
      const [assistant,items]=await Promise.all([
        call<Spec>('get',ref(row)),call<{items:Member[]}>('inspect',ref(row))
      ])
      const unique=[...new Map(items.items.map(item=>[key(item),item])).values()]
      const available=unique.filter(item=>item.kind==='step')
      if(!available.length)throw Error('当前版本没有可选的监听步骤，请先修订助手。')
      setSpec(assistant);setMembers(unique)
      choose(available.length===1?key(available[0]):'')
    }catch(e){fail(errorText(e))}
    finally{wait(false)}
  }
  useEffect(()=>{dialog.current?.showModal();void load()},[])
  useEffect(()=>{
    if(!error)return
    const field=Array.from(dialog.current?.querySelectorAll<HTMLElement>('.input-field')??[]).find(el=>{
      const name=el.dataset.field
      return name&&(error.includes('必填项 '+name)||error.includes('.'+name+' '))
    })
    if(field)field.querySelector<HTMLElement>('input,select,textarea,button')?.focus()
    else dialog.current?.querySelector<HTMLElement>('[role=alert]')?.focus()
  },[error])
  async function dismiss(){
    if(lock.current)return
    if(dirty&&!await confirmAction('放弃运行参数？','本次填写的参数与监听步骤选择不会保留。','放弃并关闭'))return
    close()
  }
  async function submit(){
    if(!spec||!selected||!consent||lock.current)return
    lock.current=true;fail('')
    try{
      const inputs=validateInputs(spec.input_schema,raw)
      wait(true)
      await call<Job>('residentStart',{...ref(row),step:ref(selected),inputs})
      started();close()
    }catch(e){fail(errorText(e))}
    finally{lock.current=false;wait(false)}
  }
  return <dialog className="resident-dialog" ref={dialog} aria-label="启动长期运行助手" aria-busy={busy}
    onCancel={e=>{e.preventDefault();void dismiss()}}>
    <header><h2 className="grow">启动长期运行助手</h2><button onClick={dismiss} disabled={!!spec&&busy} aria-label="关闭"><X/></button></header>
    <h3>{row.name} · v{row.version}</h3>
    {!spec&&busy&&<div role="status" className="skeleton">读取该版本的执行范围…</div>}
    {spec&&<>
      <p>{spec.description}</p>
      <label className="resident-pick">监听步骤 *
        <select required disabled={busy} value={step} onChange={e=>{choose(e.target.value);check(false);touch(true);fail('')}}>
          <option value="">请选择一个步骤版本</option>
          {steps.map((item,i)=><option key={key(item)} value={key(item)}>{i+1}. {item.name} · v{item.version}</option>)}
        </select>
      </label>
      <div className="notice">将执行整个助手。仅所选步骤版本解除单次执行超时，其他步骤仍受原有超时限制。脚本需自行实现循环或监听，正常返回后不会自动重复运行。</div>
      <details><summary>查看执行范围、权限和依赖 · {steps.length} 个步骤版本</summary>
        {members.map(item=><p key={key(item)}>
          {kinds[item.kind]} · {item.name} v{item.version}
          {item.kind==='step'&&<> · 权限 {item.capabilities?.join('、')||'无'} · 依赖 {item.dependencies?.map(d=>d.name+' '+d.version).join('、')||'无'}</>}
        </p>)}
      </details>
      <Inputs schema={spec.input_schema} value={raw} disabled={busy}
        onChange={edit} onEdit={()=>{touch(true);fail('');check(false)}}/>
      <p>{scope} 输入值不会作为重启参数保存。</p>
      <label className="resident-consent">
        <input type="checkbox" disabled={busy||!selected} checked={consent} onChange={e=>check(e.target.checked)}/>
        我已核对运行范围和权限，允许所选步骤持续使用本机资源。
      </label>
    </>}
    {error&&<div className="error" tabIndex={-1} role="alert">RESIDENT_START · {error}</div>}
    <footer>
      <button disabled={!!spec&&busy} onClick={dismiss}>取消</button>
      {spec?<button className="primary" disabled={busy||!selected||!consent} onClick={submit}>{busy?'等待确认…':'继续确认'}</button>:
        <button disabled={busy} onClick={load}>重新加载</button>}
    </footer>
  </dialog>
}

type RecordEntry={id:string;at:string;events:{node_path:string[];status:string;error_code?:string;duration_ms?:number}[]}
function Detail({row,now,close}:DialogProps & {now:number}){
  const {call}=useSession()
  const dialog=useRef<HTMLDialogElement>(null)
  const [history,setHistory]=useState<RecordEntry[]>(),[error,fail]=useState('')
  const {job}=row
  async function load(){
    fail('');setHistory(undefined)
    try{setHistory(await call<RecordEntry[]>('history',ref(row)))}
    catch(e){fail(errorText(e))}
  }
  useEffect(()=>{dialog.current?.showModal();void load()},[])
  return <dialog className="resident-dialog" ref={dialog} aria-label="长期运行详情" onCancel={close}>
    <header><h2 className="grow">长期运行详情</h2><button onClick={close} aria-label="关闭"><X/></button></header>
    <h3>{row.name} · v{row.version} <Badge job={job}/></h3>
    {job&&<>
      <p>监听步骤　{job.step.name} · v{job.step.version}　已运行 {duration(job,now)}</p>
      <p>启动时间　{date(job.startedAt)}</p>
      <p>{job.endedAt?'结束时间':'最近更新'}　{date(job.endedAt??job.updatedAt)}</p>
      {job.error&&<div className="error" role="alert">{job.error}</div>}
    </>}
    <p>{scope}</p>
    <h4>本次任务事件</h4>
    {job?.events.length?<ol className="resident-events">{job.events.map((event,i)=>
      <li key={i}>{date(event.at)} · {event.name} · {events[event.status]??event.status} {event.error}</li>
    )}</ol>:<p>当前没有任务事件。</p>}
    <h4>当前版本本机运行记录 · 最近 10 次</h4>
    {error?<div className="error" role="alert">HISTORY · {error}<button onClick={load}>重试</button></div>:
      !history?<div className="skeleton" role="status">读取本机记录…</div>:!history.length?<p>本机暂无此版本的运行记录。</p>:
        history.map(entry=>{
          const root=entry.events.find(event=>!event.node_path.length)
          return <details key={entry.id}>
            <summary>{date(entry.at)} · {root?events[root.status]??root.status:'暂无结果'}</summary>
            {entry.events.map((event,i)=><p key={i}>{event.node_path.join(' / ')||'助手'} · {events[event.status]??event.status}
              {event.duration_ms!==undefined&&' · '+event.duration_ms+' ms'} {event.error_code}</p>)}
          </details>
        })}
    <footer><button onClick={close}>关闭详情</button></footer>
  </dialog>
}
