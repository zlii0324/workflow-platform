import {useEffect,useRef,useState} from 'react'
import {CircleAlert,CircleCheck,Play,X} from 'lucide-react'
import {pretty,parseObject,ref,key,kinds,type Spec,type Property} from './model.ts'
import {useSession,type RunEvent} from './session.tsx'

type Field=Property & {enum?:unknown[];'x-sensitive'?:boolean;'x-ui'?:{widget?:string}}
type PackageItem=Pick<Spec,'uuid'|'version'|'kind'|'name'|'dependencies'|'capabilities'> & {publisher:string}
const state:Record<string,string>={preparing:'准备中',running:'运行中',waiting:'等待确认',step_success:'完成',step_failed:'失败',success:'全部完成',cancelled:'已取消',failed:'执行失败',timeout:'超时'}
const complex=(p:Field)=>p.type==='array'||p.type==='object'
const sensitive=(p:Field)=>p['x-sensitive']||['password','credential'].includes(p['x-ui']?.widget??'')
function inputValue(p:Field,v:string){
  if(p.enum)return JSON.parse(v)
  if(p.type==='null')return null
  if(p.type==='boolean')return v==='true'
  if(complex(p))return JSON.parse(v)
  if(p.type==='number'||p.type==='integer'){
    const n=Number(v)
    if(!v.trim()||!Number.isFinite(n)||(p.type==='integer'&&!Number.isInteger(n)))throw Error('请输入有效数值')
    return n
  }
  return v
}

export function Run({spec,local,close}:{spec:Spec;local:boolean;close:()=>void}){
  const {call}=useSession()
  const fields=Object.entries(spec.input_schema.properties??{}) as [string,Field][]
  const [values,update]=useState<Record<string,string>>(()=>Object.fromEntries(fields.map(([k,p])=>
    [k,p.default===undefined?'':complex(p)||p.enum?JSON.stringify(p.default):String(p.default)])))
  const [busy,wait]=useState(false),[result,show]=useState(''),[error,fail]=useState('')
  const [events,setEvents]=useState<Record<string,RunEvent>>({})
  const [items,inspect]=useState<PackageItem[]>()
  const [raw,setRaw]=useState<string>()
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{
    dialog.current?.showModal()
    if(!local)call<{items:PackageItem[]}>('inspect',ref(spec)).then(data=>inspect(data.items)).catch(e=>fail(String(e)))
    return window.workflow?.onProgress?.(e=>setEvents(old=>({...old,[JSON.stringify(e.node_path)]:e})))
  },[])
  function parameters(){
    const entries=[]
    for(const [k,p] of fields){
      const value=values[k]
      if(value==='' && !spec.input_schema.required?.includes(k))continue
      if(!value && p.type!=='string' && p.type!=='null')throw Error('请填写 '+k)
      try{entries.push([k,inputValue(p,value)])}catch{throw Error(k+' 的参数格式不正确')}
    }
    return Object.fromEntries(entries)
  }
  async function run(){
    wait(true);fail('');show('');setEvents({})
    try{
      const inputs=raw===undefined?parameters():parseObject(raw)
      const data=await call('run',{...ref(spec),inputs})
      show(pretty(data))
    }catch(e){fail(String(e))}
    finally{wait(false)}
  }
  return <dialog ref={dialog} className="run-dialog" onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <header><h2 className="grow">{spec.name}</h2><code>v{spec.version}</code><button title="关闭" disabled={busy} onClick={close}><X/></button></header>
    <div className="notice"><CircleAlert/>本机原生执行，脚本可使用当前系统账号权限。请先检查所有依赖步骤。</div>
    {!local&&<details open className="package-inspect"><summary>导入包 · {items?.length??'正在检查'} 个版本</summary>
      {items?.map(x=><div className="param" key={key(x)}><strong>{kinds[x.kind]} · {x.name}</strong> v{x.version}
        <span>发布者 {x.publisher}</span><span>声明能力 {x.capabilities?.join('、')||'无'}　依赖 {x.dependencies?.map(d=>d.name+'=='+d.version).join('、')||'无'}</span></div>)}
    </details>}
    <div className="run-toolbar"><h3 className="grow">运行参数</h3>
    {!fields.some(([,p])=>sensitive(p))&&<button disabled={busy} onClick={()=>{
      fail('')
      if(raw!==undefined){setRaw(undefined);return}
      try{setRaw(pretty(parameters()))}catch{setRaw(pretty(Object.fromEntries(fields.map(([k])=>[k,values[k]]))))}
    }}>{raw===undefined?'改用 JSON':'返回原表单'}</button>}</div>
    {raw!==undefined?<textarea aria-label="运行参数 JSON" className="code" value={raw} disabled={busy} onChange={e=>setRaw(e.target.value)}/>:
      fields.length?fields.map(([k,p])=>{
        const attrs={value:values[k],disabled:busy,onChange:(e:{target:{value:string}})=>update({...values,[k]:e.target.value})}
        return <label key={k}>{k}{spec.input_schema.required?.includes(k)?' *':''} <small>{p.description}</small>
          {p.enum?<select {...attrs}><option value="">请选择</option>{p.enum.map(v=><option key={JSON.stringify(v)} value={JSON.stringify(v)}>{String(v)}</option>)}</select>
          :p.type==='boolean'?<select {...attrs}><option value="">请选择</option><option value="true">是</option><option value="false">否</option></select>
          :complex(p)||p['x-ui']?.widget==='textarea'?<textarea {...attrs} rows={3} placeholder={complex(p)?'输入 JSON':''}/>
          :<input {...attrs} autoComplete="off" type={sensitive(p)?'password':['integer','number'].includes(p.type)?'number':'text'}/>}
        </label>
      }):<p>此资源无需输入。</p>}
    {Object.keys(events).length>0&&<div className="run-events" aria-live="polite">{Object.entries(events).map(([k,e])=>
      <div key={k}><span>{e.node_path.join(' / ')||'任务'} · {e.name}</span><b>{state[e.status]??e.status}</b>
      <small>{e.error_code??(e.duration_ms===undefined?'':e.duration_ms+' ms')}</small></div>)}</div>}
    {result&&<><h3><CircleCheck/>运行结果</h3><pre>{result}</pre></>}
    {error&&<div className="error" role="alert">{error}</div>}
    <footer><button disabled={busy} onClick={close}>关闭</button><button className="primary" disabled={busy||(!local&&!items)} onClick={run}><Play/>{busy?'正在执行…':result?'再次运行':'继续确认'}</button></footer>
  </dialog>
}
