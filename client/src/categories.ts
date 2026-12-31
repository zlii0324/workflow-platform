import type {Meta} from './model.ts'

// Older workspaces use "general" for resources without an assigned category.
export function categoryName(value?:string){
  const name=value?.trim()??''
  return name==='general'?'':name
}

const compare=(a:string,b:string)=>a.localeCompare(b,'zh-CN',{numeric:true})

export function categoryOptions(items:Pick<Meta,'category'>[]){
  return [...new Set(items.map(it=>categoryName(it.category)).filter(Boolean))].sort(compare)
}

export function groupByCategory(items:Meta[]){
  const groups=new Map<string,Meta[]>()
  for(const item of items){
    const name=categoryName(item.category)
    if(!groups.has(name))groups.set(name,[])
    groups.get(name)!.push(item)
  }
  return [...groups.entries()].sort(([a],[b])=>compare(a,b))
}

export function matchesResource(item:Meta,query:string){
  const term=query.trim().toLowerCase()
  return !term||[item.name,item.description,categoryName(item.category),...item.tags??[]]
    .join(' ').toLowerCase().includes(term)
}
