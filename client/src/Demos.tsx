import {useEffect,useRef,useState} from 'react'
import {ArrowRight,FileSpreadsheet,GitFork,Lightbulb,PackagePlus,Type,X} from 'lucide-react'
import type {Meta,Ref} from './model.ts'
import {useSession} from './session.tsx'
import {confirmAction} from './confirm.ts'
import './demos.css'

// Point to a fixed version, including when a local revision or a namesake exists.
const demos=[
  {
    id:'title',title:'报表标题助手',icon:Type,entry:'8bf9dacc-acc1-4742-912a-000000000004',
    description:'串行执行两个步骤，整理空格后将英文转为大写。仅用标准库。',
    guide:'点击「本机运行」，输入 hello   workflow 并确认，结果为 HELLO WORKFLOW。'
  },
  {
    id:'quality',title:'批次质检助手',icon:GitFork,entry:'ce8e508e-d49e-495d-93c9-000000000007',
    description:'并行计算不良率和允许的次品数量，汇合后判断批次是否达标。仅用标准库。',
    guide:'点击「本机运行」并保留默认值。982 件良品、18 件次品对应 1.80% 的不良率，低于 2% 的上限。'
  },
  {
    id:'excel',title:'Excel 订单汇总',icon:FileSpreadsheet,entry:'c5826265-afb0-41cc-a963-24a89939aa01',
    description:'两个独立步骤，先生成订单样表，再按产品汇总并导出。运行需要 openpyxl。',
    guide:'第 1 步 · 点击「本机运行」，为样表选择一个新的 .xlsx 文件名。生成后打开汇总步骤。'
  }
] as const
const summary='c5826265-afb0-41cc-a963-24a89939aa02'
const matches=(r:Ref,uuid:string)=>r.uuid===uuid&&r.version==='1.0.0'

export function DemoPicker({close,loaded}:{close:()=>void;loaded:(list:Meta[],focus:Meta)=>void}){
  const dialog=useRef<HTMLDialogElement>(null)
  const [pending,setPending]=useState(''),[error,fail]=useState('')
  const {call}=useSession()
  useEffect(()=>{dialog.current?.showModal()},[])
  async function load(demo:typeof demos[number]){
    if(pending)return
    if(!await confirmAction('载入「'+demo.title+'」？','将在当前本地库写入示例资源，复用相同版本。不会自动执行或上传。','确认载入'))return
    setPending(demo.id);fail('')
    try{
      const list=await call<Meta[]>('seed',{demo:demo.id})
      const entry=list.find(r=>matches(r,demo.entry))
      if(!entry)throw Error('未找到示例入口，请刷新本地资源库。')
      loaded(list,entry)
    }catch(e){
      fail(e instanceof Error?e.message:String(e));setPending('')
    }
  }
  return <dialog ref={dialog} aria-labelledby="demo-title" className="demo-picker"
    onCancel={e=>{e.preventDefault();if(!pending)close()}}>
    <header><PackagePlus/><h2 id="demo-title" className="grow">载入示例</h2>
      <button disabled={!!pending} aria-label="关闭" onClick={close}><X/></button>
    </header>
    <p>选择一组示例添加到本地库。已有版本会复用，不会自动运行或上传。</p>
    {demos.map(d=><button key={d.id} className={'demo-option '+d.id} aria-label={d.title}
      disabled={!!pending} onClick={()=>load(d)}>
      <span className="demo-icon"><d.icon/></span>
      <span className="grow"><strong>{d.title}</strong><span>{d.description}</span></span>
      {pending===d.id?<span role="status">载入中…</span>:<ArrowRight/>}
    </button>)}
    {error&&<div className="error" role="alert">{error}</div>}
  </dialog>
}

export function DemoGuide({spec,library,open}:{spec:Ref;library:Meta[];open:(r:Ref)=>void}){
  const [hidden,hide]=useState(false)
  const demo=demos.find(d=>matches(spec,d.entry))
  const text=matches(spec,summary)
    ?'第 2 步 · 点击「本机运行」，选择刚生成的样表，再为汇总结果选择另一个新的 .xlsx 文件名。'
    :demo?.guide
  if(!text||hidden)return null
  const next=demo?.id==='excel'&&library.find(r=>matches(r,summary))
  return <div className="demo-guide">
    <Lightbulb size={17}/><p className="grow">{text}</p>
    {next&&<button onClick={()=>open(next)}>打开汇总步骤<ArrowRight/></button>}
    <button aria-label="关闭示例说明" onClick={()=>hide(true)}><X/></button>
  </div>
}
