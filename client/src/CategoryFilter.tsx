import type {Meta} from './model.ts'

export function CategoryFilter({groups,value,onChange,disabled}:{
  groups:[string,Meta[]][];value:string;onChange:(name:string)=>void;disabled?:boolean
}){
  const named=groups.filter(([name])=>name)
  if(!named.length)return null
  return <select aria-label="资源分类" className="category-filter" value={value} disabled={disabled}
    onChange={e=>onChange(e.target.value)}>
    <option value="">全部分类</option>
    {named.map(([name,items])=><option key={name} value={name}>{name}（{items.length}）</option>)}
  </select>
}
