// Register only the local V1 relay. Never return file contents, paths or
// parser errors: OpenCode's configuration may contain provider credentials.
const fs=require('node:fs')
const path=require('node:path')
const {randomUUID}=require('node:crypto')
const {isDeepStrictEqual}=require('node:util')

const limit=2*1024*1024
const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value)&&!JSON.isRawJSON(value)
const skipped=message=>({configured:false,message})
const stat=file=>fs.lstatSync(file,{throwIfNoEntry:false})
function relay(entry){
  const command=entry?.command
  return entry?.type==='local'&&Array.isArray(command)&&command.length===8&&
    command.every(arg=>typeof arg==='string'&&arg&&!arg.includes('\0'))&&
    ['-I','-S','-B','-X','utf8'].every((arg,i)=>command[i+1]===arg)&&
    /(?:^|[/\\])mcp_stdio\.py$/.test(command[6])&&
    /(?:^|[/\\])(?:session|connection)\.json$/.test(command[7])
}

function snapshot(file){
  const info=stat(file)
  if(!info)return null
  if(!info.isFile()||info.nlink!==1||info.size>limit)throw Error()
  return fs.readFileSync(file)
}
function parse(bytes){
  const source=new TextDecoder('utf-8',{fatal:true}).decode(bytes)
  let keys=0
  const config=JSON.parse(source,(_key,value,context)=>{
    if(object(value))keys+=Object.keys(value).length
    // Preserve numeric literals, including provider IDs outside the safe range.
    if(typeof value==='number'&&context.source!==String(value))return JSON.rawJSON(context.source)
    return value
  })
  // JSON.parse silently collapses duplicate names. In valid JSON each colon
  // outside a string corresponds to exactly one object property.
  const fields=source.replace(/"(?:[^"\\]|\\.)*"/g,'').split(':').length-1
  if(!object(config)||fields!==keys)throw Error()
  return config
}

function registerV1(entry,home=process.env.USERPROFILE||require('node:os').homedir()){
  try{
    if(!path.isAbsolute(home)||!relay(entry)||entry.enabled!==true||entry.timeout!==3600000)
      return skipped('本机接入参数无效，请检查平台安装。')
    let dir=home
    for(const name of ['.config','opencode']){
      dir=path.join(dir,name)
      if(!stat(dir))fs.mkdirSync(dir,{recursive:true,mode:0o700})
      if(!stat(dir)?.isDirectory())return skipped('配置目录无效或使用了链接，请手动合并配置。')
    }
    const file=path.join(dir,'opencode.json')
    if(stat(file+'c'))return skipped('检测到 opencode.jsonc，请手动合并配置。')
    const original=snapshot(file)
    let config
    try{config=original?parse(original):{}}
    catch{return skipped('无法安全解析 opencode.json，请检查 JSON 或手动合并。')}
    if(!Object.hasOwn(config,'mcp'))config.mcp={}
    const {mcp}=config
    if(!object(mcp))return skipped('已有 MCP 设置无法自动合并，请检查配置。')
    if(Object.hasOwn(mcp,'servers')||[2,'2','v2'].includes(config.version)||/\/v2\//i.test(config.$schema))
      return skipped('检测到 OpenCode V2 配置，请手动合并 V2 接入。')
    const previous=mcp.workflowstudio
    if(previous===false||previous?.enabled===false)
      return skipped('workflowstudio 已在 OpenCode 中禁用。')
    if(previous!==undefined&&!relay(previous))
      return skipped('已有自定义 workflowstudio 服务，请手动合并配置。')
    const next={type:'local',enabled:true,timeout:entry.timeout,...previous,command:[...entry.command]}
    if(isDeepStrictEqual(previous,next))return {configured:true}
    mcp.workflowstudio=next
    const output=JSON.stringify(config,null,2)+'\n'
    if(Buffer.byteLength(output)>limit)return skipped('OpenCode 配置过大，请手动合并。')
    const temp=file+'.'+randomUUID()+'.tmp'
    try{
      fs.writeFileSync(temp,output,{flag:'wx',mode:0o600,flush:true})
      if(original){
        fs.accessSync(file,fs.constants.W_OK)
        if(!snapshot(file)?.equals(original))return skipped('OpenCode 配置已更改，请稍后重试。')
        fs.renameSync(temp,file)
      }else{
        // Publish without replacing a file created concurrently.
        fs.linkSync(temp,file)
      }
    }finally{fs.rmSync(temp,{force:true})}
    return {configured:true}
  }catch{return skipped('无法更新 OpenCode 配置，请检查文件权限或手动合并。')}
}
module.exports={registerV1}
