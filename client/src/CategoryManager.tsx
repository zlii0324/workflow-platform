import {useEffect,useRef,useState,type FormEvent} from 'react'
import {createPortal} from 'react-dom'
import {Folder,FolderCog,FolderPlus,Plus,Trash2,X} from 'lucide-react'
import {categoryName,groupByCategory,type Catalog} from './categories.ts'
import {kinds,ref,type Meta} from './model.ts'
import {RequiredMark} from './RequiredMark.tsx'
import {confirmAction} from './confirm.ts'
import {useSession} from './session.tsx'

type Props={
  disabled:boolean;names:string[];items:Meta[]
  changed:(catalog:Catalog,name:string,created:boolean)=>void
}

export function CategoryManager(props:Props){
  const [open,setOpen]=useState(false)
  return <>
    <button className="category-manage" disabled={props.disabled} onClick={()=>setOpen(true)}>
      {props.names.length?<><FolderCog/>管理分类</>:<><FolderPlus/>新增分类</>}
    </button>
    {open&&<ManagerDialog {...props} close={()=>setOpen(false)}/>}
  </>
}

function summary(rows:Meta[]){
  return (['step','workflow','assistant'] as const)
    .map(kind=>({kind,count:rows.filter(row=>row.kind===kind).length}))
    .filter(x=>x.count).map(x=>x.count+' 个'+kinds[x.kind]).join('、')||'暂无资源'
}

function ManagerDialog({items,names,changed,close}:Props & {close:()=>void}){
  const {call}=useSession()
  const dialog=useRef<HTMLDialogElement>(null)
  const [value,setValue]=useState(''),[error,fail]=useState(''),[busy,setBusy]=useState(false)
  const groups=groupByCategory(items,names).filter(([name])=>name)
  useEffect(()=>{dialog.current?.showModal()},[])
  async function submit(name:string,rows?:Meta[]){
    if(busy)return
    setBusy(true);fail('')
    try{
      const result=rows
        ?await call<Catalog>('categoryDelete',{name,expected:rows.map(ref)})
        :await call<Catalog>('categoryCreate',{name})
      changed(result,name,!rows)
      close()
    }catch(e){fail(e instanceof Error?e.message:String(e));setBusy(false)}
  }
  function create(event:FormEvent){
    event.preventDefault()
    const name=value.trim()
    if(!name)return fail('请输入分类名称。')
    if(!categoryName(name))return fail('general 是旧版的空分类标识，请换个名称。')
    if(Array.from(name).length>256)return fail('分类最多 256 个字符。')
    if(names.includes(name))return fail('此分类已存在，请换个名称。')
    void submit(name)
  }
  async function remove(name:string,rows:Meta[]){
    const impact=rows.length?'涉及'+summary(rows)+'。这些资源会保留并移出该分类。':'三个库中都没有资源使用该分类。'
    if(await confirmAction('删除分类「'+name+'」？',impact+
      '本机草稿中的同名分类也会清空。共享库中的版本不受影响。','删除分类',true)){
      await submit(name,rows)
    }
  }
  return createPortal(<dialog className="category-manager" aria-labelledby="category-title" ref={dialog}
    onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <header><h2 id="category-title" className="grow">管理分类</h2>
      <button disabled={busy} aria-label="关闭" onClick={close}><X/></button></header>
    <p>当前账号的步骤库、流程库和助手库共用这些分类。</p>
    <form onSubmit={create}>
      <label className="grow">分类名称<RequiredMark/>
        <input autoFocus autoComplete="off" placeholder="输入新分类名称" value={value} disabled={busy}
          onChange={e=>{setValue(e.target.value);fail('')}}/>
      </label>
      <button className="primary" disabled={busy||!value.trim()}><Plus/>新增分类</button>
    </form>
    {error&&<div className="error" role="alert">{error}</div>}
    <h3>已有分类 <small>{groups.length}</small></h3>
    {groups.length?<ul>{groups.map(([name,rows])=><li key={name}>
      <Folder size={17}/><div className="grow"><strong>{name}</strong><p>{summary(rows)}</p></div>
      <button disabled={busy} aria-label={'删除分类「'+name+'」'} title="删除分类" onClick={()=>remove(name,rows)}>
        <Trash2/>删除</button>
    </li>)}</ul>:<p className="category-empty">暂无分类，可以先创建一个空分类。</p>}
    {busy&&<p role="status">正在更新分类…</p>}
  </dialog>,document.body)
}
