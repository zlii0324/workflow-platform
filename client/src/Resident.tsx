import {useEffect,useRef,useState} from 'react'
import {Activity,RefreshCw,Radio,X} from 'lucide-react'
import {RequiredMark} from './RequiredMark.tsx'
import {Inputs,validateInputs} from './Inputs.tsx'
import {key,kinds,ref,loopGroupLabel,type Spec} from './model.ts'
import {roundEventText} from './debug.ts'
import {useSession,type ResidentJob as Job} from './session.tsx'
import {confirmAction} from './confirm.ts'
import './resident.css'

type Member=Pick<Spec,'uuid'|'version'|'kind'|'name'|'capabilities'|'dependencies'>
const statuses={starting:'启动中',running:'运行中',waiting:'等待确认',exiting:'退出循环中',stopping:'停止中',stopped:'已停止',completed:'已完成',failed:'失败'}
const events:Record<string,string>={...statuses,preparing:'准备环境',step_success:'步骤完成',step_failed:'步骤失败',success:'已完成',timeout:'已超时',cancelled:'已取消',skipped:'已跳过',paused:'已暂停'}
const isActive=(job:Job)=>!job.endedAt&&(!!job.loops?.length||!!job.step)&&['starting','running','waiting','exiting','stopping'].includes(job.status)
const errorText=(e:unknown)=>e instanceof Error?e.message:'请求失败，请重试。'
const date=(at:number)=>new Date(at).toLocaleString('zh-CN',{hour12:false})
const scope='请保持客户端开启，最小化时也会自动续期。断网时已授权的任务可能继续运行。退出账号或关闭窗口会停止任务，下次登录不会自动重启。'
function duration(job:Job,now:number){
  const seconds=Math.max(0,Math.floor((now-job.startedAt)/1000))
  return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(v=>String(v).padStart(2,'0')).join(':')
}
function loopText(flow:NonNullable<Job['loops']>[number]){
  return flow.name+' · '+(flow.count?flow.count+' 轮':'持续循环')+' · 间隔 '+flow.interval_seconds+' 秒'
}
function schedule(job:Job){
  if(job.step)return '监听步骤 · '+job.step.name
  return job.loops?.map(loopText).join('，')
}
function eventText(event:Job['events'][number]){
  const group=event.group&&loopGroupLabel(event.group)
  const status=roundEventText(event,true)
  if(event.status==='loop_wait')return (status??'等待下一轮')+' · 第 '+event.iteration+' 轮完成 · '+(group||event.name)
  const role=group?group+' · 组内 · ':event.downstream?'下游 · ':''
  return role+event.name+(event.iteration?' · 第 '+event.iteration+' 轮':'')+
    ' · '+(status??events[event.status]??event.status)+(event.error?' · '+event.error:'')
}

// A delayed list reply must not roll back a newer event, even after navigating away.
export function useResidents(notify?:(message:string)=>void){
  const {call}=useSession()
  const [active,set]=useState<Job[]>([]),[loading,busy]=useState(true),[error,fail]=useState('')
  const [failure,report]=useState('')
  const seq=useRef(0),previous=useRef<Job[]>([])
  function receive(list:Job[]){
    const ended=list.filter(item=>item.endedAt&&previous.current.some(job=>
      key(item)===key(job)&&item.startedAt===job.startedAt))
    const failed=ended.find(item=>item.status==='failed')
    if(failed)report('「'+failed.name+'」运行失败 · '+(failed.error||'执行异常')+'。请在助手库查看本机调试记录。')
    const exited=ended.find(item=>item.status==='completed'&&item.loop_exited)
    if(exited)notify?.('「'+exited.name+'」已满足退出条件，循环已结束。')
    previous.current=list.filter(isActive)
    set(previous.current)
  }
  async function refresh(){
    const token=++seq.current
    busy(true);fail('')
    try{
      const list=await call<Job[]>('residentList')
      if(seq.current===token)receive(list)
    }catch(e){if(seq.current===token)fail(errorText(e))}
    finally{if(seq.current===token)busy(false)}
  }
  useEffect(()=>{
    const unsubscribe=window.workflow?.onResidents?.(list=>{
      ++seq.current;receive(list);busy(false);fail('')
    })
    void refresh()
    return ()=>{++seq.current;unsubscribe?.()}
  },[])
  return {active,loading,error,refresh,failure,dismiss:()=>report('')}
}

function Badge({job}:{job:Job}){
  return <span className="resident-state" data-status={job.status}>{statuses[job.status]}</span>
}

type BoardProps={jobs:ReturnType<typeof useResidents>;openLibrary:()=>void}
export function Residents({jobs,openLibrary}:BoardProps){
  const {call}=useSession()
  const [now,tick]=useState(Date.now()),[detail,show]=useState('')
  const [pending,wait]=useState(''),[failure,fail]=useState('')
  const locked=useRef(false)
  const count=jobs.active.length
  useEffect(()=>{
    if(!count)return
    const timer=window.setInterval(()=>tick(Date.now()),1000)
    return ()=>window.clearInterval(timer)
  },[count])
  async function stop(job:Job){
    if(locked.current)return
    locked.current=true
    try{
      if(!await confirmAction('停止长期运行助手？','将中断「'+job.name+'」当前执行。已写入的文件和外部操作不会撤销。','确认停止'))return
      fail('');wait(key(job))
      await call<Job>('residentStop',ref(job))
      await jobs.refresh()
    }catch(e){fail(errorText(e))}
    finally{locked.current=false;wait('')}
  }
  const selected=jobs.active.find(job=>key(job)===detail)
  return <main className="residents">
    <header>
      <h2><Activity size={20}/>长期运行助手</h2>
      <span className="grow" role="status">活跃任务 {count} 个</span>
      <button type="button" disabled={jobs.loading} onClick={()=>{fail('');void jobs.refresh()}}><RefreshCw/>{jobs.loading?'刷新中…':'刷新'}</button>
    </header>
    {(failure||jobs.error)&&<div className="error" role="alert">{failure||jobs.error}</div>}
    {jobs.loading&&!count?<div className="skeleton" role="status">读取任务状态…</div>:
      !count?(jobs.error?null:<div className="empty">
        <h3>暂无正在运行的循环助手</h3>
        <p>在助手库中运行设置了持续循环的助手，或启动脚本监听。</p>
        <button onClick={openLibrary}>前往助手库</button>
      </div>):<div className="resident-grid" tabIndex={0} role="region" aria-label="长期运行任务" aria-busy={jobs.loading}>
        <table><colgroup><col/><col style={{width:104}}/><col/><col style={{width:120}}/><col/><col style={{width:136}}/></colgroup>
          <thead><tr>{['助手名称','状态','循环流程或监听步骤','已运行时长','最近状态','操作'].map(name=><th key={name}>{name}</th>)}</tr></thead>
          <tbody>{jobs.active.map(job=>{
            const id=key(job),label=schedule(job)
            const current=job.events[0],last=current?eventText(current):'—'
            return <tr key={id}>
              <th scope="row" title={job.name}>{job.name}</th>
              <td><Badge job={job}/></td>
              <td title={label}>{label}</td>
              <td>{duration(job,now)}</td>
              <td title={last} data-status={current?.status} data-group={current?.group} data-downstream={current?.downstream}
                data-no-output={current?.no_output} data-condition-unmet={current?.condition_unmet}
                data-round-ended={current?.round_ended} data-loop-exited={current?.loop_exited}>
                {current?roundEventText(current,true)??last:last}
              </td>
              <td><div className="resident-actions">
                <button onClick={()=>show(id)}>详情</button>
                <button disabled={!!pending||job.status==='stopping'} className="resident-stop" onClick={()=>stop(job)}>{pending===id?'停止中…':'停止'}</button>
              </div></td>
            </tr>
          })}</tbody>
        </table>
      </div>}
    <p className="resident-scope">{scope}</p>
    {selected&&<Detail job={selected} now={now} close={()=>show('')}/>}
  </main>
}

type ListenerProps={spec:Spec;onResidentStarted:()=>void}
export function ListenerButton({spec,onResidentStarted}:ListenerProps){
  const [open,show]=useState(false)
  if(spec.nodes?.some(n=>n.loop?.count===0))return null
  return <>
    <button onClick={()=>show(true)} title="仅适用于自行实现循环监听的步骤"><Radio/>启动监听</button>
    {open&&<Start spec={spec} onResidentStarted={onResidentStarted} close={()=>show(false)}/>}
  </>
}

function Start({spec,close,onResidentStarted}:ListenerProps & {close:()=>void}){
  const {call}=useSession()
  const dialog=useRef<HTMLDialogElement>(null),lock=useRef(false)
  const [members,setMembers]=useState<Member[]>([])
  const [step,choose]=useState(''),[raw,edit]=useState('{}')
  const [dirty,touch]=useState(false),[busy,wait]=useState(false),[error,fail]=useState('')
  const steps=members.filter(item=>item.kind==='step')
  const selected=steps.find(item=>key(item)===step)
  async function load(){
    fail('');wait(true)
    try{
      const {items}=await call<{items:Member[]}>('inspect',ref(spec))
      const available=items.filter(item=>item.kind==='step')
      if(!available.length)throw Error('没有可选的监听步骤，请先编辑助手。')
      setMembers(items)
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
    if(!selected||lock.current)return
    lock.current=true;fail('')
    try{
      const inputs=validateInputs(spec.input_schema,raw)
      wait(true)
      await call<Job>('residentStart',{...ref(spec),step:ref(selected),inputs})
      close();onResidentStarted()
    }catch(e){fail(errorText(e))}
    finally{lock.current=false;wait(false)}
  }
  return <dialog className="resident-dialog" ref={dialog} aria-label="启动监听" aria-busy={busy}
    onCancel={e=>{e.preventDefault();void dismiss()}}>
    <header><h2 className="grow">启动监听</h2><button onClick={dismiss} disabled={!!members.length&&busy} aria-label="关闭"><X/></button></header>
    <h3>{spec.name}</h3>
    {!members.length&&busy&&<div role="status" className="skeleton">读取执行范围…</div>}
    {!!members.length&&<>
      <p>{spec.description}</p>
      <label className="resident-pick">监听步骤<RequiredMark/>
        <select required disabled={busy} value={step} onChange={e=>{choose(e.target.value);touch(true);fail('')}}>
          <option value="">请选择一个步骤</option>
          {steps.map((item,i)=><option key={key(item)} value={key(item)}>{i+1}. {item.name}</option>)}
        </select>
      </label>
      <div className="notice">将执行整个助手。所选步骤将解除超时限制，需由脚本自行实现持续监听。要重复执行普通流程，请在助手编排中设置流程循环。</div>
      <details><summary>查看执行范围、权限和依赖 · {steps.length} 个步骤</summary>
        {members.map(item=><p key={key(item)}>
          {kinds[item.kind]} · {item.name}
          {item.kind==='step'&&<> · 权限 {item.capabilities?.join('、')||'无'} · 依赖 {item.dependencies?.map(d=>d.name+' '+d.version).join('、')||'无'}</>}
        </p>)}
      </details>
      <Inputs schema={spec.input_schema} value={raw} disabled={busy}
        onChange={edit} onEdit={()=>{touch(true);fail('')}}/>
      <p>{scope}</p>
    </>}
    {error&&<div className="error" tabIndex={-1} role="alert">{error}</div>}
    <footer>
      <button disabled={!!members.length&&busy} onClick={dismiss}>取消</button>
      {members.length?<button className="primary" disabled={busy||!selected} onClick={submit}>{busy?'正在启动…':'启动监听'}</button>:
        <button disabled={busy} onClick={load}>重新加载</button>}
    </footer>
  </dialog>
}

function Detail({job,now,close}:{job:Job;now:number;close:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{dialog.current?.showModal()},[])
  return <dialog className="resident-dialog" ref={dialog} aria-label="长期运行详情" onCancel={close}>
    <header><h2 className="grow">长期运行详情</h2><button onClick={close} aria-label="关闭"><X/></button></header>
    <h3>{job.name} <Badge job={job}/></h3>
    {job.step?<p>{schedule(job)}</p>:<div className="resident-schedule">
      {job.loops?.map((flow,i)=><p key={i} data-group={flow.group}>{loopText(flow)}</p>)}
      <p>{job.status==='exiting'?'已命中退出条件。等待已启动的流程结束，不再进入下一轮。':
        job.hasLoopExit?'任一退出条件满足时，整个助手退出循环。也可在列表中点击「停止」。':
        '未设置退出条件，助手将持续循环。可在列表中点击「停止」。'}</p>
      {job.events.some(e=>e.round_ended)&&<p>命中「本轮结束」后，有数据的分支仍按连线条件执行。下游处理完再等待下一轮。</p>}
    </div>}
    <p>已运行 {duration(job,now)}　启动时间 {date(job.startedAt)}</p>
    <p>最近更新 {date(job.updatedAt)}</p>
    <h4>本次任务事件</h4>
    {job.events.length?<ol className="resident-events">{job.events.map((event,i)=>
      <li key={i} data-status={event.status} data-group={event.group} data-downstream={event.downstream}
        data-no-output={event.no_output} data-condition-unmet={event.condition_unmet}
        data-round-ended={event.round_ended} data-loop-exited={event.loop_exited}>{date(event.at)} · {eventText(event)}</li>
    )}</ol>:<p>当前没有任务事件。</p>}
    <footer><button onClick={close}>关闭详情</button></footer>
  </dialog>
}
