import {fileOptions} from './inputModel.ts'
import type {Binding,Property,Ref,Schema,Spec} from './model.ts'

export type Card=Ref & {
  id:string;x:number;y:number;depends_on:string[];bindings:Record<string,Binding>;confirm_required?:boolean
}
type Field=Property & {
  title?:string
  items?:Field;properties?:Record<string,Field>;required?:string[];additionalProperties?:boolean
  enum?:unknown[];minimum?:number;maximum?:number;minLength?:number;maxLength?:number
  'x-sensitive'?:boolean;'x-data-type'?:string;'x-sources'?:string[]
}
type Port={field:Field;required:boolean}
type Layer='workflow'|'assistant'
const fieldName=/^[a-z_][a-z0-9_]*$/
const properties=(s:Schema)=>s.properties??{}
const sensitive=(p:Field)=>!!p['x-sensitive']||p['x-data-type']==='secret'

function ordered(kind:Layer,cards:Card[],parts:Spec[]){
  if(!cards.length)throw Error('请至少添加一个节点。')
  if(cards.length>(kind==='workflow'?100:30))throw Error('节点数超过当前层级限制。')
  if(parts.length!==cards.length)throw Error('请加载全部节点的锁定版本。')
  const index=new Map<string,Spec>(),used=new Set<string>()
  cards.forEach((c,i)=>{
    const p=parts[i]
    if(!c.id?.trim()||c.id==='@output'||index.has(c.id))throw Error('节点标识重复或无效。')
    if(!p||p.uuid!==c.uuid||p.version!==c.version||p.status&&p.status!=='ready')
      throw Error(c.id+' 的锁定版本不可用。')
    if(p.kind!==(kind==='workflow'?'step':'workflow'))throw Error(c.id+' 的节点类型与编排层级不符。')
    index.set(c.id,p)
  })
  for(const c of cards){
    if(new Set(c.depends_on).size!==c.depends_on.length)throw Error(c.id+' 有重复连线。')
    for(const id of c.depends_on){
      if(!index.has(id))throw Error(c.id+' 引用了不存在的前驱 '+id+'。')
      used.add(id)
    }
  }
  // Stable topological order keeps independent branches in their canvas insertion order.
  const sorted:Card[]=[],done=new Set<string>()
  while(sorted.length<cards.length){
    const next=cards.find(c=>!done.has(c.id)&&c.depends_on.every(id=>done.has(id)))
    if(!next)throw Error('节点之间存在环路，请检查连线。')
    sorted.push(next)
    done.add(next.id)
  }
  if(kind==='workflow'&&sorted.some((c,i)=>i>0&&(c.depends_on.length!==1||c.depends_on[0]!==sorted[i-1].id)))
    throw Error('流程须连成一条单链，不能并行、分叉或存在孤立节点。')
  return {index,sorted,ends:sorted.filter(c=>!used.has(c.id))}
}

export function accepts(source:Field|undefined,target:Field):boolean{
  if(!source)return false
  if(source.type!==target.type)return source.type==='integer'&&target.type==='number'
  const from=fileOptions(source),to=fileOptions(target)
  // A save destination must never silently reuse a preceding output file.
  if(to?.save||from?.save)return !!to?.save&&!!from?.save
  if(!!from!==!!to)return false
  if(from?.accept.length&&to?.accept.length&&!from.accept.some(ext=>to.accept.includes(ext)))return false
  if(target.type==='array'&&target.items)return accepts(source.items,target.items)
  if(target.type==='object'){
    const src=source.properties??{},dest=target.properties??{}
    if(target.required?.some(k=>!source.required?.includes(k)))return false
    if(target.additionalProperties===false&&Object.keys(src).some(k=>!Object.hasOwn(dest,k)))return false
    return Object.entries(dest).every(([k,p])=>!Object.hasOwn(src,k)||accepts(src[k],p))
  }
  return true
}

function constant(value:unknown,p:Field):boolean{
  if(fileOptions(p)||sensitive(p)||p.enum&&!p.enum.some(x=>JSON.stringify(x)===JSON.stringify(value)))return false
  switch(p.type){
    case 'null':return value===null
    case 'boolean':return typeof value==='boolean'
    case 'integer':case 'number':
      return typeof value==='number'&&Number.isFinite(value)&&(p.type==='number'||Number.isInteger(value))&&
        value>=(p.minimum??-Infinity)&&value<=(p.maximum??Infinity)
    case 'string':return typeof value==='string'&&[...value].length>=(p.minLength??0)&&[...value].length<=(p.maxLength??Infinity)
    case 'array':return Array.isArray(value)&&(!p.items||value.every(x=>constant(x,p.items!)))
    case 'object':{
      if(!value||typeof value!=='object'||Array.isArray(value))return false
      const props=p.properties??{}
      return !p.required?.some(k=>!Object.hasOwn(value,k))&&Object.entries(value).every(([k,v])=>
        Object.hasOwn(props,k)?constant(v,props[k]):p.additionalProperties!==false)
    }
    default:return false
  }
}

function allows(field:Field,source:Binding['source']){
  const allowed=field['x-sources']
  return !allowed||allowed.includes(source)||allowed.includes(source==='node'?'upstream':source==='input'?'parent_input':'constant')
}
function unique(id:string,name:string,used:Map<string,Port>,reserved:Set<string>){
  const prefix=id.toLowerCase().replace(/[^a-z0-9_]/g,'_').replace(/^([0-9])/,'n$1')
  const base=prefix+'_'+name
  let alias=base,n=2
  while(used.has(alias)||reserved.has(alias))alias=base+'_'+n++
  return alias
}
function schema(ports:Map<string,Port>,empty:string){
  const properties=Object.fromEntries([...ports].map(([k,p])=>[k,p.field]))
  const required=[...ports].filter(([,p])=>p.required).map(([k])=>k)
  const result={type:'object' as const,properties,required,additionalProperties:false}
  return ports.size?result:{...result,description:empty}
}

// A shared top-level input must satisfy both consumers. Keep defaults and validation
// rules separate when they differ, even if both fields happen to be strings.
function sameInput(a:Field,b:Field){
  const rules=({description,type,...rest}:Field)=>JSON.stringify(rest)
  return (accepts(a,b)||accepts(b,a))&&rules(a)===rules(b)
}

export function compileGraph(kind:Layer,cards:Card[],parts:Spec[]):Pick<Spec,'nodes'|'outputs'|'input_schema'|'output_schema'>{
  const {index,sorted,ends}=ordered(kind,cards,parts)
  const inputs=new Map<string,Port>(),outputs=new Map<string,Port>()
  const reserved=new Set(parts.flatMap(p=>Object.keys(properties(p.input_schema))))
  function input(name:string,field:Field,required:boolean,id:string,manual:boolean):Binding{
    if(!fieldName.test(name))throw Error(id+' 的输入路径应为 /字段名，字段名使用 snake_case。')
    const previous=inputs.get(name)
    const separateDestination=!!previous&&!manual&&fileOptions(field)?.save
    if(previous&&(!sameInput(previous.field,field)||separateDestination)){
      if(manual)throw Error('手动映射的输入 '+name+' 存在类型或约束冲突。')
      name=unique(id,name,inputs,reserved)
    }
    const prior=inputs.get(name)
    const exposed=separateDestination?{...field,title:id+' · '+(field.title||name)}:field
    inputs.set(name,{field:prior&&accepts(prior.field,field)?prior.field:exposed,required:required||!!prior?.required})
    return {source:'input',path:'/'+name}
  }
  // Reserve explicit aliases before auto-wiring, irrespective of node order.
  for(const card of sorted){
    const spec=index.get(card.id)!.input_schema
    for(const [name,b] of Object.entries(card.bindings??{})){
      if(!Object.hasOwn(properties(spec),name))throw Error(card.id+' 没有参数 '+name+'。')
      const goal=properties(spec)[name]
      if(!allows(goal,b.source))throw Error(card.id+'.'+name+' 不允许该映射来源。')
      if(b.source==='input'){
        if(!b.path?.startsWith('/'))throw Error('输入路径应以 / 开头。')
        input(b.path.slice(1),goal,!!spec.required?.includes(name),card.id,true)
      }
    }
  }
  const nodes=sorted.map((c,i)=>{
    const spec=index.get(c.id)!.input_schema
    const upstream=kind==='workflow'?sorted.slice(0,i).reverse().map(n=>n.id):c.depends_on
    function bind(name:string,goal:Field):Binding{
      const label=c.id+'.'+name
      const override=Object.hasOwn(c.bindings??{},name)?c.bindings[name]:undefined
      if(override){
        const {source,path,node,value}=override
        if(source==='input')return {source,path}
        if(source==='constant'){
          if(sensitive(goal))throw Error(label+' 是敏感参数，不能绑定固定值。')
          if(!constant(value,goal))throw Error(label+' 的固定值类型或取值不符合约束。')
          return {source,value}
        }
        if(source!=='node'||!node||!upstream.includes(node))throw Error(label+' 必须引用已连接的前驱节点。')
        if(!path?.startsWith('/'))throw Error(label+' 的上游路径应以 / 开头。')
        let output:Field|undefined={...index.get(node)!.output_schema,description:'输出'}
        for(const key of path.slice(1).split('/')){
          if(!fieldName.test(key)||!output?.properties||!Object.hasOwn(output.properties,key))
            throw Error(label+' 的上游字段不存在。')
          output=output.properties[key]
        }
        if(!accepts(output,goal))throw Error(label+' 和上游字段类型不兼容。')
        return {source,node,path}
      }
      if(allows(goal,'node')){
        const node=upstream.find(id=>{
          const ports=properties(index.get(id)!.output_schema)
          return Object.hasOwn(ports,name)&&accepts(ports[name],goal)
        })
        if(node)return {source:'node',node,path:'/'+name}
      }
      if(!allows(goal,'input'))throw Error(label+' 需要手动指定来源。')
      return input(name,goal,!!spec.required?.includes(name),c.id,false)
    }
    const bindings=Object.fromEntries(Object.entries(properties(spec)).map(([name,p])=>[name,bind(name,p)]))
    return {id:c.id,uuid:c.uuid,version:c.version,x:c.x,y:c.y,depends_on:[...c.depends_on],bindings,confirm_required:!!c.confirm_required}
  })
  const counts=new Map<string,number>()
  for(const {id} of ends)for(const name of Object.keys(properties(index.get(id)!.output_schema)))
    counts.set(name,(counts.get(name)??0)+1)
  const outputBindings=new Map<string,Binding>(),names=new Set(counts.keys())
  for(const {id} of ends){
    const spec=index.get(id)!.output_schema
    for(const [name,field] of Object.entries(properties(spec))){
      const alias=counts.get(name)===1?name:unique(id,name,outputs,names)
      outputs.set(alias,{field,required:!!spec.required?.includes(name)})
      outputBindings.set(alias,{source:'node',node:id,path:'/'+name})
    }
  }
  return {nodes,outputs:Object.fromEntries(outputBindings),input_schema:schema(inputs,'无需输入'),output_schema:schema(outputs,'无输出字段')}
}
