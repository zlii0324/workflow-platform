// Only these device settings may be read or changed over IPC. In particular
// neither credentials nor interpreter paths belong to the renderer.
const fs = require('node:fs')
const path = require('node:path')
const {parseEnv} = require('node:util')
const {randomUUID} = require('node:crypto')
const connection = ['WF_URL','WF_PUBLIC_KEY']
const DEFAULT_LLM_TIMEOUT_SECONDS=1800
const fields = [...connection,'WF_OUTPUT_DIR','WF_WHEELHOUSE','WF_PIP_INDEX_URL','WF_PIP_CERT','WF_DEPENDENCY_TIMEOUT','WF_LLM_TIMEOUT_SECONDS']
function checkedValue(name,raw){
  if(typeof raw!=='string'||raw.length>2048||/[\x00-\x1f'\x7f]/.test(raw))throw Error(name+' 不能包含单引号、换行或控制字符。')
  const value=raw.trim()
  if(value){
    if(name==='WF_URL'||name==='WF_PIP_INDEX_URL'){
      let url
      try{url=new URL(value)}catch{throw Error(name+' 请填写完整地址。')}
      if(!/^https?:\/\//i.test(value)||/[\s\\?#]/.test(value)||url.username||url.password||!url.hostname||
        (name==='WF_URL'&&url.protocol!=='https:'&&!['localhost','127.0.0.1','[::1]'].includes(url.hostname)))
        throw Error(name+' 请使用不带凭据、查询或片段的地址。远程登录要求 HTTPS。')
    }else if(name==='WF_PUBLIC_KEY'){
      if(!/^[a-fA-F0-9]{64}$/.test(value))throw Error('WF_PUBLIC_KEY 需要 64 位十六进制公钥。')
    }else if(name==='WF_DEPENDENCY_TIMEOUT'){
      if(!/^\d+$/.test(value)||+value<1||+value>3600)throw Error('WF_DEPENDENCY_TIMEOUT 请填写 1–3600 秒。')
    }else if(name==='WF_LLM_TIMEOUT_SECONDS'){
      if(!/^\d+$/.test(value)||+value<60||+value>3600)throw Error('WF_LLM_TIMEOUT_SECONDS 请填写 60 至 3600 之间的整数秒数，或留空使用默认值。')
    }else if(!path.isAbsolute(value))throw Error(name+' 请填写绝对路径。')
  }
  return name==='WF_PUBLIC_KEY'?value.toLowerCase():value
}
function llmTimeoutSeconds(raw=''){
  return Number(checkedValue('WF_LLM_TIMEOUT_SECONDS',raw)||DEFAULT_LLM_TIMEOUT_SECONDS)
}
function validate(patch, current, admin) {
  if(!patch||typeof patch!=='object'||Array.isArray(patch)||!Object.keys(patch).length)throw Error('没有需要保存的配置。')
  const result={}
  for(const [name,raw] of Object.entries(patch)){
    if(!(admin?fields:connection).includes(name)||Object.hasOwn(process.env,name))throw Error('该设置由系统管理，不能修改。')
    result[name]=checkedValue(name,raw)
  }
  if(admin){
    const next={...current,...result}
    if(next.WF_PIP_INDEX_URL&&(next.WF_PACKAGE_INDEX||next.WF_PACKAGE_LOCK))throw Error('WF_PIP_INDEX_URL 与现有静态镜像冲突，请先由管理员调整镜像策略。')
    if(next.WF_PIP_CERT&&!next.WF_PIP_INDEX_URL)throw Error('WF_PIP_INDEX_URL 请同时填写证书对应的镜像地址。')
  }
  return result
}
function writeSettings(file,patch,expected){
  const source=fs.existsSync(file)?fs.readFileSync(file,'utf8'):''
  const before=parseEnv(source)
  const newline=source.includes('\r\n')?'\r\n':'\n'
  let output=source
  for(const [name,value] of Object.entries(patch)){
    if((before[name]??'')!==(expected[name]??''))throw Error('配置文件已在其他位置修改，请重新加载后再试。')
    const pattern=new RegExp('^[ \\t]*(?:export[ \\t]+)?'+name+'[ \\t]*=[^\\r\\n]*','gm')
    const line=name+"='"+value+"'"
    output=pattern.test(output)?output.replace(pattern,()=>line):output+(output.endsWith('\n')?'':newline)+line+newline
  }
  const after=parseEnv(output)
  for(const [name,value] of Object.entries({...before,...patch})){
    if(after[name]!==value)throw Error('无法安全更新多行配置，请核对配置文件。')
  }
  const tmp=file+'.'+randomUUID()+'.tmp'
  try{
    fs.writeFileSync(tmp,output,{flag:'wx',mode:0o600,flush:true})
    fs.renameSync(tmp,file)
  }finally{fs.rmSync(tmp,{force:true})}
}
function describe(current,admin,defaults){
  const keys=admin?fields:connection
  if(admin)defaults={...defaults,WF_LLM_TIMEOUT_SECONDS:String(DEFAULT_LLM_TIMEOUT_SECONDS)}
  const values={},invalid=[]
  for(const name of keys){
    try{values[name]=checkedValue(name,current[name]||'')}
    catch{values[name]='';invalid.push(name)}
  }
  return {values,invalid,locked:keys.filter(k=>Object.hasOwn(process.env,k)),defaults}
}
function outputPath(dir,custom,extensions=[],create=true){
  const folder=custom||path.join(dir,'outputs')
  if(create)fs.mkdirSync(folder,{recursive:true,mode:0o700})
  const stamp=new Date().toISOString().replace(/[-:.TZ]/g,'')
  return path.join(folder,'处理结果-'+stamp+'-'+randomUUID().slice(0,6)+(extensions.length?'.'+extensions[0]:''))
}
module.exports={checkedValue,describe,validate,writeSettings,outputPath,llmTimeoutSeconds,DEFAULT_LLM_TIMEOUT_SECONDS}
