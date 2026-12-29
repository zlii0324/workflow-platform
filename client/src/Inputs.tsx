import {useEffect,useId,useState,useRef} from 'react'
import {Braces,FolderOpen,List,Plus,Save,X} from 'lucide-react'
import {parseObject,pretty} from './model.ts'
import {useSession} from './session.tsx'
import {defaults,emptyValue,equal,fieldLabel,fileOptions,hasSecrets,isObject,secret,type FileOptions,type InputRule,type Values} from './inputModel.ts'
import './inputs.css'
export {validateInputs} from './inputModel.ts'

type FieldProps={rule:InputRule;value:unknown;onChange:(v:unknown)=>void}
function FileField({id,label,options,value,onChange,required,description}:{
  id:string;label:string;options:FileOptions;value:string;onChange:FieldProps['onChange'];required?:boolean;description?:string
}){
  const {call}=useSession()
  const [busy,setBusy]=useState(false),[error,fail]=useState('')
  async function pick(){
    setBusy(true);fail('')
    try{
      const path=await call<string|null>('chooseFile',options)
      if(path!==null)onChange(path)
    }catch(e){fail(e instanceof Error?e.message:'无法打开文件选择窗口，请手动输入路径。')}
    finally{setBusy(false)}
  }
  return <>
    <div className="file-picker">
      <label className="grow"><input id={id} aria-label={label} aria-required={!!required} aria-describedby={description}
        type="text" spellCheck={false} autoComplete="off" disabled={busy} value={value}
        placeholder={options.save?'输入目标文件路径':'输入已有文件路径'}
        onChange={e=>{fail('');onChange(e.target.value||undefined)}}/></label>
      <button type="button" disabled={busy} onClick={pick}>
        {options.save?<><Save/>另存为</>:<><FolderOpen/>选择文件</>}
      </button>
    </div>
    {options.accept.length>0&&<small className="file-accept">支持 {options.accept.join('、')}</small>}
    {error&&<div role="alert" className="error">{error}</div>}
  </>
}

function Properties({rule,value,onChange}:FieldProps){
  const obj=isObject(value)?value:{}
  const fields=Object.entries(rule.properties??{}).sort(([,a],[,b])=>(a['x-ui']?.order??0)-(b['x-ui']?.order??0))
  if(!fields.length)return <p>{rule.description||'此资源无需输入。'}</p>
  return fields.map(([name,p])=>{
    const required=rule.required?.includes(name)
    const current=Object.hasOwn(obj,name)?obj[name]:undefined
    function change(v:unknown){
      const next={...obj,[name]:v}
      if(v===undefined)delete next[name]
      onChange(next)
    }
    return <Field key={name} name={name} rule={p} required={required} value={current} onChange={change}/>
  })
}

function Field({name,rule:p,required,value,onChange}:FieldProps&{name:string;required?:boolean}){
  const id=useId()
  const widget=p['x-ui']?.widget
  const options=p.enum??(p.type==='boolean'?[true,false]:undefined)
  const active=value!==undefined
  const attrs={id,'aria-required':!!required,'aria-describedby':p.description?id+'-description':undefined}
  const label=p.title||name
  function control(){
    const file=fileOptions(p)
    if(file)return <FileField id={id} label={label} options={file} required={required} value={typeof value==='string'?value:''}
      description={attrs['aria-describedby']} onChange={onChange}/>
    if(options&&!secret(p)){
      const selected=options.findIndex(x=>equal(x,value))
      return <select {...attrs} value={selected<0?'':String(selected)} onChange={e=>onChange(e.target.value===''?undefined:options[Number(e.target.value)])}>
        <option value="">请选择</option>
        {options.map((x,i)=><option key={i} value={i}>{typeof x==='boolean'?(x?'是':'否'):typeof x==='string'?x:JSON.stringify(x)}</option>)}
      </select>
    }
    if(p.type==='object'){
      if(!active&&!required)return <button id={id} type="button" onClick={()=>onChange(emptyValue(p))}><Plus/>填写对象</button>
      return <div id={id} className="input-children" role="group" aria-label={label}>
        <Properties rule={p} value={value} onChange={onChange}/>
        {!active&&<button type="button" onClick={()=>onChange(emptyValue(p))}>使用默认或空对象</button>}
      </div>
    }
    if(p.type==='array'){
      const items=Array.isArray(value)?value:[]
      const rule=p.items??{type:'string'}
      if(widget==='multi_select'&&rule.enum&&!secret(rule)){
        const choices=rule.enum
        return <select {...attrs} multiple value={choices.flatMap((opt,i)=>items.some(v=>equal(v,opt))?[String(i)]:[])}
          onChange={e=>onChange(Array.from(e.target.selectedOptions,o=>choices[Number(o.value)]))}>
          {choices.map((opt,i)=><option key={i} value={i}>{String(opt)}</option>)}
        </select>
      }
      return <div id={id} className="input-children" role="group" aria-label={label}>
        {items.map((child,i)=><div className="array-entry" key={i}>
          <Field name={name+'['+i+']'} rule={rule} value={child} required onChange={v=>onChange(items.map((old,j)=>i===j?v:old))}/>
          <button type="button" aria-label={'删除 '+name+'['+i+']'} onClick={()=>onChange(items.filter((_,j)=>i!==j))}><X/></button>
        </div>)}
        <div className="array-actions">
          <button type="button" disabled={p.maxItems!==undefined&&items.length>=p.maxItems} onClick={()=>onChange([...items,emptyValue(rule)])}><Plus/>添加一项</button>
          {!active&&<button type="button" onClick={()=>onChange([])}>使用空数组</button>}
          {active&&<small>共 {items.length} 项</small>}
        </div>
      </div>
    }
    if(p.type==='null')return <button type="button" id={id} disabled={value===null} onClick={()=>onChange(null)}>{value===null?'null':'设为 null'}</button>
    const numeric=p.type==='integer'||p.type==='number'
    const text=typeof value==='string'||typeof value==='number'?String(value):''
    if(widget==='textarea'&&!secret(p))return <textarea {...attrs} value={text} rows={3} onChange={e=>onChange(e.target.value)}/>
    const type=secret(p)?'password':numeric?'number':widget==='date'?'date':'text'
    return <label className="input-control"><input {...attrs} aria-label={label} type={type} value={text} autoComplete="off" spellCheck={false}
      min={p.minimum} max={p.maximum} step={p.type==='integer'?1:'any'}
      onChange={e=>onChange(numeric?(e.target.value===''?undefined:Number(e.target.value)):e.target.value)}/></label>
  }
  return <div className="input-field" data-field={name}>
    <div className="input-heading">
      <label htmlFor={id}>{label} {required&&<span>必填</span>}</label>
      <small>{fieldLabel(p)}</small>
      {active&&!required&&<button type="button" onClick={()=>onChange(undefined)}>清除</button>}
    </div>
    {p.description&&<p id={id+'-description'}>{p.description}</p>}
    {control()}
  </div>
}

export function Inputs({schema,value,onChange,onEdit,disabled=false,title='运行参数'}:{
  schema:InputRule;value:string;onChange:(v:string)=>void;onEdit?:()=>void;disabled?:boolean;title?:string
}){
  const {call}=useSession()
  const current=useRef(value)
  current.current=value
  const [fileError,report]=useState('')
  const [raw,setRaw]=useState(false)
  const allowRaw=!hasSecrets(schema)
  const editing=raw&&allowRaw
  let obj:Values|undefined
  try{obj=parseObject(value)}catch{ /* Keep invalid edits available in the JSON editor. */ }
  useEffect(()=>{
    if(editing||!obj)return
    let cancelled=false
    const filled=defaults(schema,obj) as Values
    if(!equal(obj,filled))onChange(pretty(filled))
    const files=Object.entries(schema.properties??{}).filter(([name,rule])=>
      schema.required?.includes(name)&&fileOptions(rule)?.save&&!Object.hasOwn(filled,name))
    if(!files.length)return
    // One merged update keeps multiple output fields and edits made while
    // waiting for the native paths. Never replace user-supplied values.
    Promise.all(files.map(async([name,rule])=>[name,await call<string>('outputFile',fileOptions(rule))] as const))
      .then(pairs=>{
        if(cancelled)return
        const values=defaults(schema,parseObject(current.current)) as Values
        for(const [k,path] of pairs)if(!Object.hasOwn(values,k))Object.defineProperty(values,k,{value:path,enumerable:true})
        onChange(pretty(values))
      }).catch(()=>{if(!cancelled)report('默认输出位置不可用，请选择其他保存位置。')})
    return ()=>{cancelled=true}
  },[schema,editing])
  // Suggested paths and defaults come from the form, never mark those as user edits.
  function edit(text:string){
    onEdit?.()
    onChange(text)
  }
  return <fieldset className="schema-inputs" disabled={disabled}>
    <div className="run-toolbar"><h3 className="grow">{title}</h3>
      {allowRaw&&<button type="button" disabled={editing&&!obj} onClick={()=>setRaw(!editing)}>
        {editing?<><List/>返回表单</>:<><Braces/>改用 JSON</>}
      </button>}
    </div>
    {editing?<textarea aria-label={title+" JSON"} className="code" spellCheck={false} value={value} onChange={e=>edit(e.target.value)}/>
      :obj&&<Properties rule={schema} value={obj} onChange={v=>edit(pretty(v))}/>}
    {fileError&&<div role="alert" className="notice">{fileError}</div>}
    {!obj&&<div className="error" role="alert">请输入有效的 JSON 对象。</div>}
  </fieldset>
}
