import {parseObject} from './model.ts'

export type InputRule={
  type:string;title?:string;description?:string;default?:unknown;enum?:unknown[]
  properties?:Record<string,InputRule>;required?:string[];additionalProperties?:boolean|InputRule
  items?:InputRule;minItems?:number;maxItems?:number
  minimum?:number;maximum?:number;minLength?:number;maxLength?:number;pattern?:string
  format?:string;accept?:string[]|string
  writeOnly?:boolean;'x-ui'?:{widget?:string;order?:number;accept?:string[]|string};'x-sensitive'?:boolean;'x-data-type'?:string
}
export type Values=Record<string,unknown>
export const isObject=(x:unknown):x is Values=>!!x && typeof x==='object' && !Array.isArray(x)
export const secret=(p:InputRule)=>!!p.writeOnly||!!p['x-sensitive']||p['x-data-type']==='secret'||['password','credential'].includes(p['x-ui']?.widget??'')
export function hasSecrets(p:InputRule):boolean{
  return secret(p)||Object.values(p.properties??{}).some(hasSecrets)||!!(p.items&&hasSecrets(p.items))
    ||(typeof p.additionalProperties==='object'&&hasSecrets(p.additionalProperties))
}

export type FileOptions={save:boolean;accept:string[]}
export function fileOptions(p:InputRule):FileOptions|undefined{
  if(p.type!=='string'||secret(p))return
  const format=[p.format,p['x-ui']?.widget,p['x-data-type']].find(x=>x==='file'||x==='save-file'||x==='save_file')
  if(!format)return
  const raw=p.accept??p['x-ui']?.accept
  const extensions=(Array.isArray(raw)?raw:typeof raw==='string'?raw.split(','):[])
    .filter(item=>typeof item==='string')
    .map(item=>item.trim().toLowerCase().replace(/^\*?\.?/,''))
    .filter(item=>/^[a-z0-9]+(?:\.[a-z0-9]+)*$/.test(item))
    .map(item=>'.'+item)
  return {save:format!=='file',accept:[...new Set(extensions)]}
}

export function fieldLabel(p:InputRule){
  const file=fileOptions(p)
  return file?(file.save?'另存为':'文件'):p.type
}

export type OutputFile={field:string;path:string}
export function outputFiles(rule:InputRule,value:unknown,field=''):OutputFile[]{
  if(secret(rule))return []
  if(rule.type==='array'&&rule.items&&Array.isArray(value)){
    return value.flatMap((entry,i)=>outputFiles(rule.items!,entry,field+'['+i+']'))
  }
  if(rule.type==='object'&&isObject(value)){
    return Object.entries(rule.properties??{}).flatMap(([key,child])=>
      Object.hasOwn(value,key)?outputFiles(child,value[key],field?field+'.'+key:key):[])
  }
  return typeof value==='string'&&value.trim()&&fileOptions(rule)?[{field,path:value}]:[]
}

export function defaults(p:InputRule,value:unknown):unknown{
  if(value===undefined&&!secret(p))value=p.default
  if(isObject(value)&&p.type==='object'){
    const result={...value}
    for(const [name,rule] of Object.entries(p.properties??{})){
      const v=defaults(rule,Object.hasOwn(value,name)?value[name]:undefined)
      if(v!==undefined)Object.defineProperty(result,name,{value:v,writable:true,enumerable:true,configurable:true})
    }
    return result
  }
  if(Array.isArray(value)&&p.items)return value.map(v=>defaults(p.items!,v))
  return value
}

export function emptyValue(p:InputRule):unknown{
  if(!secret(p)&&p.default!==undefined)return defaults(p,p.default)
  if(p.enum?.length&&!secret(p))return p.enum[0]
  if(p.type==='object')return defaults(p,{})
  if(p.type==='array')return []
  if(p.type==='integer'||p.type==='number')return p.minimum??0
  if(p.type==='boolean')return false
  return p.type==='null'?null:''
}

export function equal(a:unknown,b:unknown):boolean{
  if(isObject(a)&&isObject(b))return Object.keys(a).length===Object.keys(b).length&&
    Object.entries(a).every(([k,v])=>Object.hasOwn(b,k)&&equal(v,b[k]))
  if(Array.isArray(a)&&Array.isArray(b))return a.length===b.length&&a.every((v,i)=>equal(v,b[i]))
  return a===b
}

// Catch common mistakes before the native confirmation. The runner enforces the full schema.
function check(p:InputRule,v:unknown,path:string){
  const error=(msg:string)=>{throw Error(path+' '+msg)}
  if(p.enum&&!p.enum.some(choice=>equal(choice,v)))error('不在可选值内')
  if(p.type==='object'&&isObject(v)){
    const properties=p.properties??{}
    for(const name of p.required??[])if(!Object.hasOwn(v,name))error('缺少必填项 '+name)
    for(const [name,child] of Object.entries(v)){
      const rule=Object.hasOwn(properties,name)?properties[name]:p.additionalProperties
      if(rule===false)error('含有未声明字段 '+name)
      if(typeof rule==='object')check(rule,child,path+'.'+name)
    }
  }else if(p.type==='array'&&Array.isArray(v)){
    if(p.minItems!==undefined&&v.length<p.minItems)error('至少需 '+p.minItems+' 项')
    if(p.maxItems!==undefined&&v.length>p.maxItems)error('最多允许 '+p.maxItems+' 项')
    if(p.items)v.forEach((item,i)=>check(p.items!,item,path+'['+i+']'))
  }else if(p.type==='string'&&typeof v==='string'){
    const file=fileOptions(p)
    if(file){
      if(!v.trim()||v.includes('\0'))error('请填写有效的文件路径')
      if(file.accept.length&&!file.accept.some(ext=>v.toLowerCase().endsWith(ext))){
        error('文件扩展名应为 '+file.accept.join('、'))
      }
    }
    const length=Array.from(v).length
    if(p.minLength!==undefined&&length<p.minLength)error('至少需 '+p.minLength+' 个字符')
    if(p.maxLength!==undefined&&length>p.maxLength)error('最多允许 '+p.maxLength+' 个字符')
  }else if((p.type==='number'||p.type==='integer')&&typeof v==='number'&&Number.isFinite(v)){
    if(p.type==='integer'&&!Number.isSafeInteger(v))error('需要安全范围内的整数')
    if(p.minimum!==undefined&&v<p.minimum)error('不能小于 '+p.minimum)
    if(p.maximum!==undefined&&v>p.maximum)error('不能大于 '+p.maximum)
  }else if(!(p.type==='boolean'&&typeof v==='boolean')&&!(p.type==='null'&&v===null)&&p.type){
    error('需要 '+p.type+' 类型的值')
  }
}

export function validateInputs(schema:InputRule,raw:string):Values{
  let value:Values
  try{value=parseObject(raw)}catch{throw Error('请输入有效的 JSON 对象。')}
  const filled=defaults(schema,value) as Values
  check({additionalProperties:false,...schema},filled,'运行参数')
  return filled
}
