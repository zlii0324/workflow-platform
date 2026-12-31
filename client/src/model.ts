export type Kind='step'|'workflow'|'assistant'
export type Ref={uuid:string;version:string}
export type Meta=Ref & {name:string;description:string;kind:Kind;category?:string;tags?:string[];status?:string;origin?:'local'|'generated'|'imported'}
export type Property={type:string;description:string;default?:unknown}
export type Schema={type:'object';properties:Record<string,Property>;required?:string[]}
export type Binding={source:'input'|'node'|'constant';node?:string;path?:string;value?:unknown}
export type WorkflowLoop={count:number;interval_seconds:number;group?:string}
export type BranchCondition={op:'empty'|'not_empty'|'eq'|'ne'|'regex'|'always';path?:string;value?:string|number|boolean}
export const loopGroupLabel=(id:string)=>'循环组 '+id.replace(/^g([1-9][0-9]*)$/,'$1')
type NodeRef=Ref & {id:string;x?:number;y?:number;confirm_required?:boolean;loop?:WorkflowLoop;conditions?:Record<string,BranchCondition>;end_round?:BranchCondition;exit_loop?:BranchCondition;bindings:Record<string,Binding>;depends_on:string[]}
export type Spec=Meta & {scenarios:string[];input_schema:Schema;output_schema:Schema;
  code?:string;nodes?:NodeRef[];outputs?:Record<string,Binding>;timeout_seconds?:number;
  capabilities?:string[];confirm_required?:boolean;dependencies?:Array<{name:string;version:string}>}
export const kinds={step:'步骤',workflow:'流程',assistant:'助手'}
export const key=(ref:Ref)=>ref.uuid+'@'+ref.version
export const ref=({uuid,version}:Ref)=>({uuid,version})
export const isLocal=(item?:Meta)=>item?.origin==='local'||item?.origin==='generated'
export function nextPatch(base:Ref,library:Ref[]){
  const prefix=base.version.slice(0,base.version.lastIndexOf('.')+1)
  let patch=BigInt(base.version.slice(prefix.length))
  for(const item of library){
    if(item.uuid!==base.uuid || !item.version.startsWith(prefix))continue
    const current=BigInt(item.version.slice(prefix.length))
    if(current>patch)patch=current
  }
  return prefix+(patch+1n)
}
export const pretty=(o:unknown)=>JSON.stringify(o,null,2)
export function parseObject(s:string){
  const v=JSON.parse(s)
  if(!v || typeof v!=='object'||Array.isArray(v))throw Error('请输入 JSON 对象。')
  return v
}
export function initial(schema:Schema){
  return pretty(Object.fromEntries(Object.entries(schema.properties||{}).filter(([k,p])=>
    p.default!==undefined || (schema.required??[]).includes(k)).map(([k,p])=>[k,p.default??(
      p.type==='boolean'?false:p.type==='array'?[]:p.type==='object'?{}:['integer','number'].includes(p.type)?0:p.type==='null'?null:''
    )])))
}
const pointer=(field:string)=>'/'+field.replaceAll('~','~0').replaceAll('/','~1')
export function compose(kind:Kind,parts:Spec[]){
  if(!parts.length)throw Error('请添加至少一个节点。')
  const nodes=parts.map((part,i):NodeRef=>{
    if(part.kind!==(kind==='workflow'?'step':'workflow'))throw Error('节点类型不正确。')
    const prev=parts[i-1]
    const bindings=Object.fromEntries<Binding>(Object.entries(part.input_schema.properties??{}).map(([field,p])=>{
      const out=prev?.output_schema.properties?.[field]
      if(prev && (!out || (out.type!==p.type && !(out.type==='integer'&&p.type==='number'))))
        throw Error('第 '+(i+1)+' 个节点的参数 '+field+' 需要前一个节点提供同名兼容输出。')
      return [field,prev?{source:'node',node:'n'+i,path:pointer(field)}:{source:'input',path:pointer(field)}]
    }))
    return {...ref(part),id:'n'+(i+1),bindings,depends_on:i?['n'+i]:[]}
  })
  const output_schema=parts.at(-1)!.output_schema
  const outputs=Object.fromEntries(Object.keys(output_schema.properties??{}).map(field=>[field,{source:'node',node:'n'+parts.length,path:pointer(field)}]))
  return {nodes,input_schema:parts[0].input_schema,output_schema,outputs}
}
