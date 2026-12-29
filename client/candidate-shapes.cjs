// Extend selected ports with anonymous JSON structure. Only terms from the
// approved request can leave the device, never schema text or default values.
const aliasPattern=/^wf_key_[1-9][0-9]*$/
const types=new Set(['string','integer','number','boolean','array','object','null'])

// Normalise legacy picker declarations without exposing paths or extensions.
function fileFormat(field){
  if(field.type!=='string')return
  const format=[field.format,field['x-ui']?.widget,field['x-data-type']]
    .find(value=>['file','save-file','save_file'].includes(value))
  return format?.replace('_','-')
}

function describeStructures(selected,budget){
  const names=new Map(),aliases=new Map()
  let remaining=Math.min(48000,budget)
  function alias(name){
    if(!names.has(name))names.set(name,'wf_key_'+(names.size+1))
    return names.get(name)
  }
  for(const {item,wire,matches} of selected){
    for(const [group,schema] of [['outputs',item.output_schema],['inputs',item.input_schema]]){
      const props=Object.values(schema.properties??{})
      wire[group].forEach((port,index)=>{
        if(!['object','array'].includes(port.type)||remaining<=0)return
        // Match inputModel.hasSecrets before allocating aliases, including
        // schema-valued additionalProperties that the wire shape omits.
        let count=0
        function canDescribe(field,depth=0){
          if(!field||typeof field!=='object')return true
          if(depth>12||++count>80||field['x-sensitive']||field.writeOnly||
            field['x-data-type']==='secret'||['password','credential'].includes(field['x-ui']?.widget))return false
          return canDescribe(field.items,depth+1)&&canDescribe(field.additionalProperties,depth+1)&&
            Object.values(field.properties??{}).every(child=>canDescribe(child,depth+1))
        }
        if(!canDescribe(props[index]))return
        const fields=new Map()
        function shape(field){
          if(!field||!types.has(field.type))return
          const spec={type:field.type}
          const format=fileFormat(field)
          if(format)spec.format=format
          if(field.type==='array'){
            spec.items=shape(field.items)
            if(!spec.items)return
          }
          if(field.type==='object'){
            const entries=Object.entries(field.properties??{})
            if(!entries.length||entries.length>80)return
            spec.properties={}
            spec.required=[]
            spec.additionalProperties=field.additionalProperties!==false
            for(const [name,child] of entries){
              if(!/^[a-z_][a-z0-9_]*$/.test(name))return
              const nested=shape(child)
              if(!nested)return
              const token=alias(name)
              fields.set(token,name)
              spec.properties[token]={...nested,matches:matches(name+' '+(child.description??''))}
              if(field.required?.includes(name))spec.required.push(token)
            }
          }
          return spec
        }
        const detail=shape(props[index])
        if(!detail)return
        const bytes=Buffer.byteLength(JSON.stringify(JSON.stringify({shape:detail})))-3
        if(bytes>remaining)return
        remaining-=bytes
        port.shape=detail
        if(group==='outputs')for(const [id,name] of fields)aliases.set(id,name)
      })
    }
  }
  return aliases
}

// Compile a generated consumer's declared aliases into a local JSON Schema.
// The runner validates the original keys first. It only projects a private
// copy into the script's vocabulary. Never edit source or a saved resource.
function resolveInput(schema,aliases){
  function resolve(field,depth){
    if(!field||typeof field!=='object'||depth>16)throw Error('输入参数结构无效或嵌套过深。')
    if(Object.hasOwn(field,'x-wf-alias'))throw Error('字段代号只能由本机解析。')
    if(field.type==='array'&&field.items)return {...field,items:resolve(field.items,depth+1)}
    if(field.type!=='object'||!field.properties)return field
    const entries=[],keys=new Map()
    for(const [name,p] of Object.entries(field.properties)){
      const child=resolve(p,depth+1)
      const useAlias=depth>0&&aliasPattern.test(name)
      if(useAlias&&!aliases.has(name))throw Error('新步骤引用了本次候选输出以外的字段代号。')
      const real=useAlias?aliases.get(name):name
      keys.set(name,real)
      entries.push([real,useAlias?{...child,'x-wf-alias':name}:child])
    }
    if(new Set(keys.values()).size!==keys.size)throw Error('新步骤的输入字段代号重复。')
    const result={...field,properties:Object.fromEntries(entries)}
    if(Array.isArray(field.required))result.required=field.required.map(k=>keys.get(k)??k)
    return result
  }
  return resolve(schema,0)
}
module.exports={describeStructures,resolveInput,fileFormat}
