// Account-scoped preferences. The renderer never receives saved credentials.
const fs = require('node:fs')
const path = require('node:path')
const {randomUUID} = require('node:crypto')
const {config,compose} = require('./llm.cjs')

const localHosts = new Set(['localhost','127.0.0.1','[::1]'])
function requireThat(value,message){
  if(!value)throw Error(message)
}

function readOpenCode(home=process.env.USERPROFILE||require('node:os').homedir()){
  const file=path.join(home,'.config','opencode','opencode.json')
  let source
  try{
    const stat=fs.statSync(file)
    if(!stat.isFile()||stat.size>2*1024*1024)throw Error()
    source=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''))
  }catch(e){
    throw Error(e.code==='ENOENT'?'找不到用户目录下的 .config/opencode/opencode.json。':'无法读取 OpenCode 配置，请检查 JSON 格式、文件大小和读取权限。')
  }
  const providers=source?.provider
  const first=providers&&typeof providers==='object'&&!Array.isArray(providers)?Object.values(providers)[0]:null
  const {apiKey,baseURL}=first?.options??{}
  requireThat(typeof apiKey==='string'&&/^[!-~]{1,4096}$/.test(apiKey.trim())&&!/^\{(env|file):/.test(apiKey.trim()),
    '首个 provider 缺少可用的 options.apiKey。')
  requireThat(typeof baseURL==='string'&&baseURL.trim(),'首个 provider 缺少 options.baseURL，请检查大小写。')
  return {key:apiKey.trim(),values:{baseUrl:baseURL.trim(),model:'DeepSeek-V4.1-Flash',profile:'auto'}}
}

function createAiSettings({dir,defaults={},safeStorage,confirmHost,openCodeHome}){
  const file=path.join(dir,'ai-settings.json')
  const scope=path.basename(path.dirname(dir))+'/'+path.basename(dir)
  const allowedHosts=(defaults.WF_LLM_ALLOWED_HOSTS||'').toLowerCase().split(',').map(x=>x.trim()).filter(Boolean)
  let revision=randomUUID(), staged

  function canEncrypt(){
    try{
      return !!safeStorage?.isEncryptionAvailable()&&
        !(process.platform==='linux'&&safeStorage.getSelectedStorageBackend?.()==='basic_text')
    }catch{return false}
  }
  function read(){
    try{
      const data=JSON.parse(fs.readFileSync(file,'utf8'))
      if(data.version!==1||typeof data.baseUrl!=='string'||typeof data.model!=='string'||
         !['auto','deepseek','compatible'].includes(data.profile))throw Error()
      return data
    }catch(e){
      if(e.code==='ENOENT')return null
      throw Error('无法读取个人 AI 设置，请恢复默认设置后重试。')
    }
  }
  function write(data){
    const tmp=file+'.'+randomUUID()+'.tmp'
    try{
      fs.mkdirSync(dir,{recursive:true,mode:0o700})
      fs.writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600})
      fs.renameSync(tmp,file)
    }catch{
      try{fs.unlinkSync(tmp)}catch{}
      throw Error('无法保存个人 AI 设置，请检查本机工作区权限。')
    }
    revision=randomUUID()
  }
  function fields(saved){
    if(saved)return {baseUrl:saved.baseUrl,model:saved.model,profile:saved.profile}
    const key=defaults.WF_LLM_API_KEY
    let baseUrl=defaults.WF_LLM_BASE_URL?.trim()||''
    let model=defaults.WF_LLM_MODEL?.trim()||'DeepSeek-V4.1-Flash'
    if(key&&model.includes(key))model=''
    if(baseUrl){
      try{
        const url=new URL(baseUrl)
        if(url.username||url.password||url.search||url.hash||(key&&baseUrl.includes(key)))baseUrl=''
      }catch{baseUrl=''}
    }
    const profile=defaults.WF_LLM_PROFILE?.trim().toLowerCase()
    return {baseUrl,model,profile:['deepseek','compatible'].includes(profile)?profile:'auto'}
  }
  function describe(saved){
    return {...fields(saved),custom:!!saved,allowedHosts,canStoreKey:canEncrypt(),
      hasKey:saved?!!(saved.secret||saved.useDefaultKey):!!defaults.WF_LLM_API_KEY}
  }
  function validate(values){
    const {baseUrl,model,profile}=values
    requireThat(baseUrl&&baseUrl.length<=2048&&!/[\s\\]/.test(baseUrl),'请输入有效的模型 API 地址。')
    requireThat(model&&['deepseek','compatible','auto'].includes(profile),'请填写模型名称并选择接口模式。')
    let url
    try{url=new URL(baseUrl)}catch{throw Error('模型 API 地址无效。')}
    const env={WF_LLM_BASE_URL:baseUrl,WF_LLM_MODEL:model,WF_LLM_PROFILE:profile,
      WF_LLM_ALLOWED_HOSTS:allowedHosts.length?allowedHosts.join(','):url.hostname}
    const {endpoint}=config(env)
    return {env,endpoint,url}
  }
  function deviceEndpoint(){
    try{return config(defaults).endpoint}catch{return null}
  }
  function readKey(saved,endpoint){
    if(!saved||saved.useDefaultKey){
      requireThat(endpoint===deviceEndpoint(),'设备默认接口已变更，请重新填写或清除 API Key。')
      return defaults.WF_LLM_API_KEY||''
    }
    if(!saved.secret)return ''
    try{
      const record=JSON.parse(safeStorage.decryptString(Buffer.from(saved.secret,'base64')))
      if(record.scope!==scope||record.endpoint!==endpoint||typeof record.key!=='string')throw Error()
      return record.key
    }catch{throw Error('无法解密已保存的 API Key，请重新填写或清除密钥。')}
  }
  function environment(){
    const saved=read()
    if(!saved)return {...defaults,llmRevision:revision}
    const {env,endpoint}=validate(saved)
    return {...env,WF_LLM_TIMEOUT_SECONDS:defaults.WF_LLM_TIMEOUT_SECONDS,
      llmRevision:revision,WF_LLM_API_KEY:readKey(saved,endpoint)}
  }
  async function handle(req,isCurrent){
    if(req.action==='llmSettings'||req.action==='llmSettingsReset')staged=null
    if(req.action==='llmSettingsOpenCode'){
      const {values,key}=readOpenCode(openCodeHome)
      const {env,endpoint}=validate(values)
      config({...env,WF_LLM_API_KEY:key})
      staged={id:randomUUID(),endpoint,key,until:Date.now()+600000}
      return {...values,importId:staged.id}
    }
    if(req.action==='llmSettingsReset'){
      try{fs.rmSync(file,{force:true})}catch{throw Error('无法恢复默认 AI 设置，请检查工作区权限。')}
      revision=randomUUID()
      return describe(null)
    }
    const saved=read()
    if(req.action==='llmSettings')return describe(saved)
    const current=describe(saved)
    const before=revision
    requireThat(typeof req.baseUrl==='string'&&typeof req.model==='string'&&
      (req.apiKey===undefined||typeof req.apiKey==='string')&&
      (req.clearKey===undefined||typeof req.clearKey==='boolean'),'AI 设置格式无效。')
    const values={baseUrl:req.baseUrl.trim(),model:req.model.trim(),profile:req.profile??'auto'}
    const {env,url,endpoint}=validate(values)
    let key=req.apiKey?.trim()||''
    if(req.importId!==undefined){
      requireThat(!key&&!req.clearKey&&staged&&req.importId===staged.id&&endpoint===staged.endpoint&&Date.now()<staged.until,
        '导入已失效或地址已更改，请重新读取 OpenCode 配置。')
      key=staged.key
    }
    requireThat(key.length<=4096&&!/[^!-~]/.test(key)&&!(key&&req.clearKey),'请检查 API Key，不能包含空格或换行。')
    let previous
    try{previous=saved?validate(saved).endpoint:deviceEndpoint()}catch{}
    const keep=current.hasKey&&!key&&!req.clearKey
    if(keep)requireThat(previous===endpoint,'接口地址已变更，请重新填写 API Key 或选择清除密钥。')
    env.WF_LLM_API_KEY=keep?readKey(saved,endpoint):key
    config(env) // Also reject credentials embedded in the URL or model ID.
    const oldOrigin=previous?new URL(previous).origin:null
    if(!localHosts.has(url.hostname)&&!allowedHosts.length&&url.origin!==oldOrigin){
      requireThat(await confirmHost?.(url.host),'未确认此模型主机，操作已取消。')
    }
    requireThat(isCurrent()&&revision===before,'登录或设置已变化，请重新打开 AI 设置。')
    if(req.action==='llmSettingsTest')return compose({action:'llmTest'},null,isCurrent,env)
    requireThat(req.action==='llmSettingsSave','未知的 AI 设置操作。')
    const data={version:1,...values}
    if(keep){
      if(saved?.secret)data.secret=saved.secret
      else data.useDefaultKey=true
    }else if(key){
      requireThat(canEncrypt(),'系统安全存储不可用，无法保存 API Key。')
      try{
        const record=JSON.stringify({scope,endpoint,key})
        data.secret=safeStorage.encryptString(record).toString('base64')
      }catch{throw Error('无法加密 API Key，原配置未修改。')}
    }
    write(data)
    staged=null
    return describe(data)
  }
  return {handle,environment}
}

module.exports={createAiSettings}
