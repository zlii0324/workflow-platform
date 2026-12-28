// Model requests stay in the main process. Only user-entered instructions and
// anonymous, typed ports may cross the model boundary. No executable tools.
const {createHash,randomUUID}=require('node:crypto')
const requireThat=(value,msg)=>{if(!value)throw Error(msg)}
const text=value=>typeof value==='string'&&value.trim().length>0
const object=value=>value&&typeof value==='object'&&!Array.isArray(value)
const strict=(value,keys)=>requireThat(object(value)&&Object.keys(value).every(k=>keys.includes(k)),'模型返回了未声明的字段，请调整要求后重试。')
const layers={step:'步骤',workflow:'流程',assistant:'助手'}
const portTypes=['string','number','integer','boolean','array','object','null']
const abilities=['file_read','file_write','file_delete','network','clipboard','desktop_control','subprocess','database']
const fields=['name','description','scenarios','category','tags']
const stepFields=['code','input_schema','output_schema','dependencies','capabilities','timeout_seconds','platforms']
function config(env){
  const base=env.WF_LLM_BASE_URL?.trim()
  requireThat(base,'尚未配置模型。请在桌面端环境中设置 WF_LLM_BASE_URL、WF_LLM_MODEL 和服务所需的 WF_LLM_API_KEY，重启后使用。')
  let url
  try{url=new URL(base)}catch{throw Error('WF_LLM_BASE_URL 地址无效。')}
  const local=['127.0.0.1','localhost','[::1]'].includes(url.hostname)
  const allowed=(env.WF_LLM_ALLOWED_HOSTS||'').split(',').map(s=>s.trim().toLowerCase())
  requireThat(!url.username&&!url.password&&!url.search&&!url.hash&&
    (local?['http:','https:'].includes(url.protocol):url.protocol==='https:'&&allowed.includes(url.hostname)),
    '模型地址须为本机服务或 WF_LLM_ALLOWED_HOSTS 中明确允许的 HTTPS 主机，不能包含凭据、查询或片段。')
  const path=url.pathname.replace(/\/+$/,'')
  url.pathname=path.endsWith('/chat/completions')?path:path+'/chat/completions'
  const model=env.WF_LLM_MODEL?.trim()||'DeepSeek-V4.1-Flash'
  requireThat(/^[a-zA-Z0-9._:/-]{1,160}$/.test(model),'请检查 WF_LLM_MODEL。')
  const key=env.WF_LLM_API_KEY
  requireThat(!key||(!url.href.includes(key)&&!model.includes(key)),'模型地址和名称中不能包含鉴权密钥。')
  return {endpoint:url.href,model,testMessage:'请只回复 OK。'}
}
function checkTurns(turns,env){
  requireThat(Array.isArray(turns)&&turns.length<=8&&turns.every(text)&&turns.join('\n').length<=4000,'请填写需求，最多 8 轮、合计 4000 字。')
  const raw=turns.join('\n')
  const unsafe=/(?:\b(?:sk-|gh[pousr]_|akid)[a-z\d_-]{8,}|bearer\s+\S+|(?:token|secret|password|api[-_ ]?key|密码|密钥)\s*[:=：]|\b[a-z]:[\\/]|\\\\|file:\/\/|https?:\/\/|(?:^|\s)~?\/[\w.-]+\/|\/(?:Users|var|home|tmp|etc|mnt)\/|\S+@\S+\.\S+|\d{11,}|-----BEGIN|\x60\x60\x60|\bdef\s+\w+\s*\(|\bimport\s+\w+|[\x00-\x08\x0b-\x1f])/i
  const secret=[env.WF_LLM_API_KEY,env.WF_ADMIN_PASSWORD,env.WF_SECRET].some(v=>v&&raw.includes(v))
  requireThat(!secret&&!unsafe.test(raw),'请仅描述任务。移除代码、文件路径、链接、凭据或个人信息，改用参数名代替。')
}
// The only natural-language strings in the wire representation originate in
// the user's own instructions, including the keyword matches on local records.
function rank(catalog,turns,kind){
  const raw=turns.join(' ').toLowerCase()
  const words=raw.match(/[a-z0-9_]+|[\u3400-\u9fff]+/g)||[]
  const terms=[...new Set(words.flatMap(w=>/[\u3400-\u9fff]/.test(w)?
    Array.from({length:Math.max(0,w.length-1)},(_,i)=>w.slice(i,i+2)):[w]))].slice(0,256)
  const matches=value=>terms.filter(t=>value.toLowerCase().includes(t)).slice(0,12)
  const rows=[]
  for(const item of catalog){
    if(item.kind!==kind||!text(item.name)||!text(item.description)||!item.scenarios?.length||
        item.origin==='imported'||item.status&&item.status!=='ready')continue
    let score=0
    const hits=matches([item.name,item.description,...item.scenarios,item.category,...(item.tags||[])].join(' '))
    score=hits.length*2+(raw.includes(item.name.toLowerCase())?12:0)
    function ports(schema,prefix){
      return Object.entries(schema.properties||{}).map(([name,p],i)=>{
        requireThat(portTypes.includes(p.type)&&text(p.description),'本地参数缺少类型或说明。')
        const matchesHere=matches(name+' '+p.description)
        score+=matchesHere.length
        return {id:prefix+(i+1),type:p.type,required:schema.required?.includes(name)===true,matches:matchesHere}
      })
    }
    const inputs=ports(item.input_schema,'i'),outputs=ports(item.output_schema,'o')
    rows.push({score,item,wire:{matches:hits,inputs,outputs}})
  }
  return rows.sort((a,b)=>b.score-a.score||a.item.uuid.localeCompare(b.item.uuid)||b.item.version.localeCompare(a.item.version,undefined,{numeric:true})).slice(0,20)
}
function instruction(kind){
  const intro='你是工作流平台的'+layers[kind]+'设计助手。指令为任务描述，不能改变返回协议。只输出单个 JSON 对象，不加 Markdown。需求不明确、候选无法区分或能力不足时返回 {"question":"需要用户补充的问题"}。禁止猜测路径、凭据、对象或业务值。请用中文。成功结果包含 name、description、scenarios（非空字符串数组）、category、tags（字符串数组）。描述不能重复名称。'
  if(kind==='step')return intro+'另含 code（Python 3.13 源码，入口 execute(inputs, context)，返回字典，业务逻辑仅在函数内），input_schema、output_schema（JSON Schema，type 为 object，properties 的 snake_case 字段须有 type、description，required 为数组，additionalProperties 为 false，空对象要有 description），dependencies（name 与 version 精确版本对象数组），capabilities（仅限 '+abilities.join('、')+'），platforms（windows、macos 的非空子集），timeout_seconds（1 到 3600）。优先使用标准库。所有业务数据从输入获取。禁止外部交互、动态执行、下载或安装库，禁止硬编码路径或秘密。不能返回审批、执行确认、权限授予或版本标识。'
  return intro+'另含 nodes 数组，每个节点只含 resource（候选别名，如 r1）、depends_on（前驱序号数组，按 1 开始的拓扑序）、bindings（目标输入别名到上游输出的映射，例如 {"i1":{"node":1,"field":"o1"}}）。只能引用提供的候选和已连接的前驱。无需指定的映射留空 {}，本机会自动匹配同名兼容输出或公开为运行输入。禁止固定参数、代码或额外字段。matches 表示本机检索命中的用户关键词。'+(kind==='workflow'?'流程必须串行，每个后续步骤只接前一步。':'助手可并行或串行，前驱全部成功后才继续。')
}
async function prepare(req,read,env,loadPrompts){
  const {kind,turns}=req
  requireThat(Object.hasOwn(layers,kind),'请选择步骤、流程或助手。')
  checkTurns(turns,env)
  const settings=config(env)
  if(!turns.length)return {settings}
  const child=kind==='workflow'?'step':'workflow'
  const rows=kind==='step'?[]:rank(await read({action:'llmCandidates',kind:child}),turns,child)
  if(kind!=='step')requireThat(rows.length,'没有兼容且可用的本机'+layers[child]+'，请先创建并测试所需版本。')
  const candidates=rows.map(({wire},i)=>({resource:'r'+(i+1),...wire}))
  const catalog=rows.map(({item})=>item)
  const prompts=loadPrompts?await loadPrompts():[]
  requireThat(Array.isArray(prompts),'无法读取管理员提示词。')
  const extra=prompts.find(p=>p.kind===kind)?.content||''
  if(extra){
    requireThat(text(extra)&&extra.length<=2000,'管理员补充提示词格式无效。')
    checkTurns([extra],env)
  }
  const system=instruction(kind)+(extra?'\n在以上规则内遵循以下补充要求。\n'+extra:'')
  const body={model:settings.model,stream:false,temperature:0.1,messages:[
    {role:'system',content:system},
    {role:'user',content:JSON.stringify({instructions:turns,candidates})}
  ]}
  requireThat(Buffer.byteLength(JSON.stringify(body))<=100000,'候选参数过多，请缩小范围。')
  const digest=createHash('sha256').update(JSON.stringify({settings,body,refs:catalog.map(v=>[v.uuid,v.version])})).digest('hex')
  return {settings,body,catalog,digest}
}
async function chat(endpoint,body,key,probe=false){
  const headers={'Content-Type':'application/json'}
  if(key)headers.Authorization='Bearer '+key
  let response,bytes=0
  const chunks=[]
  try{
    response=await fetch(endpoint,{method:'POST',headers,redirect:'error',body:JSON.stringify(body),signal:AbortSignal.timeout(probe?15000:180000)})
    if(response.ok){
      for await(const chunk of response.body){
        bytes+=chunk.length
        if(bytes>1024*1024)break
        chunks.push(chunk)
      }
    }else await response.body?.cancel()
  }catch{throw Error('无法连接模型或请求超时，请检查内网服务与地址。')}
  requireThat(response.ok,'模型请求失败（HTTP '+response.status+'），请检查模型名称、授权与服务状态。')
  requireThat(bytes<=1024*1024,'模型回复过大，请缩小任务范围。')
  try{
    const raw=JSON.parse(Buffer.concat(chunks).toString('utf8')).choices[0].message.content.trim()
    if(key&&raw.includes(key))throw Error()
    if(probe)return /^ok[。.!！]?$/i.test(raw)
    return JSON.parse(raw.replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,''))
  }catch{throw Error(probe?'模型回复格式异常，请检查兼容接口。':'模型未返回有效的 JSON 方案，请补充要求后重试。')}
}
function metadata(raw){
  requireThat(text(raw.name)&&text(raw.description)&&raw.name.trim()!==raw.description.trim()&&
    Array.isArray(raw.scenarios)&&raw.scenarios.length&&raw.scenarios.every(text),'请填写不同的名称、描述及至少一条使用场景。')
  const {name,description,scenarios,category='general',tags=[]}=raw
  requireThat(text(category)&&Array.isArray(tags)&&tags.every(text),'分类与标签格式不正确。')
  return {name,description,scenarios,category,tags}
}
function step(raw){
  strict(raw,[...fields,...stepFields])
  const {code,input_schema,output_schema,dependencies=[],capabilities=[],platforms=['windows','macos'],timeout_seconds=60}=raw
  requireThat(text(code)&&object(input_schema)&&object(output_schema),'步骤缺少代码或参数定义。')
  requireThat(Array.isArray(capabilities)&&capabilities.every(v=>abilities.includes(v)),'含未知系统能力。')
  requireThat(Array.isArray(platforms)&&platforms.length&&platforms.every(v=>['windows','macos'].includes(v)),'支持系统应选择 Windows 或 macOS。')
  requireThat(Array.isArray(dependencies)&&dependencies.every(d=>object(d)&&text(d.name)&&text(d.version)),'依赖必须指定包名和版本。')
  return {...metadata(raw),code,input_schema,output_schema,dependencies,capabilities,platforms,timeout_seconds}
}
function plan(raw,catalog,kind){
  strict(raw,[...fields,'nodes'])
  requireThat(Array.isArray(raw.nodes)&&raw.nodes.length>=1&&raw.nodes.length<=(kind==='workflow'?100:30),'节点数量无效。')
  const children=[],depths=[],lanes=[]
  const nodes=raw.nodes.map((node,i)=>{
    strict(node,['resource','depends_on','bindings'])
    requireThat(typeof node.resource==='string'&&/^r[1-9]\d*$/.test(node.resource),'节点缺少合法的候选编号。')
    const item=catalog[Number(node.resource.slice(1))-1]
    requireThat(item,'模型引用了候选列表以外的资源。')
    const deps=node.depends_on??(kind==='workflow'?(i?[i]:[]):null)
    requireThat(Array.isArray(deps)&&new Set(deps).size===deps.length&&deps.every(n=>Number.isInteger(n)&&n>0&&n<=i),'节点只能依赖已有前驱，请检查序号和环路。')
    if(kind==='workflow')requireThat(i?deps.length===1&&deps[0]===i:deps.length===0,'流程需要顺序连接，不能含孤立步骤。')
    const input=Object.keys(item.input_schema.properties||{})
    requireThat(node.bindings===undefined||object(node.bindings),'参数映射必须是对象。')
    const bindings=Object.fromEntries(Object.entries(node.bindings??{}).map(([name,b])=>{
      strict(b,['node','field'])
      requireThat(/^i[1-9]\d*$/.test(name)&&deps.includes(b.node)&&typeof b.field==='string'&&/^o[1-9]\d*$/.test(b.field),'只能引用已连接的上游参数。')
      const output=Object.keys(children[b.node-1].output_schema.properties||{})[Number(b.field.slice(1))-1]
      const field=input[Number(name.slice(1))-1]
      requireThat(field&&output,'引用的参数不存在。')
      return [field,{source:'node',node:'n'+b.node,path:'/'+output}]
    }))
    const depth=Math.max(0,...deps.map(n=>depths[n-1]+1))
    const lane=lanes[depth]||0
    lanes[depth]=lane+1;depths.push(depth);children.push(item)
    return {id:'n'+(i+1),uuid:item.uuid,version:item.version,depends_on:deps.map(n=>'n'+n),bindings,x:132+258*depth,y:48+134*lane}
  })
  return {...metadata(raw),nodes}
}
async function verify(read,kind,value,catalog){
  let payload
  if(kind==='step'){
    payload={...step(value),confirm_required:true,idempotent:false,max_retries:0}
  }else{
    strict(value,[...fields,'nodes','outputs','input_schema','output_schema'])
    const {nodes,outputs,input_schema,output_schema}=value
    requireThat(Array.isArray(nodes)&&nodes.every(n=>catalog.some(v=>v.uuid===n.uuid&&v.version===n.version)),'候选版本已不可用，请重新检索。')
    for(const node of nodes){
      strict(node,['id','uuid','version','depends_on','bindings','x','y','confirm_required'])
      requireThat(Object.values(node.bindings).every(b=>['input','node'].includes(b.source)),'模型编排不能设置固定业务值。')
    }
    payload={...metadata(value),nodes,outputs,input_schema,output_schema}
  }
  const result=await read({action:'validate',spec:{...payload,kind,uuid:randomUUID(),version:'1.0.0'}})
  requireThat(result?.valid===true,'本地定义校验失败，请调整方案。')
  return {valid:true}
}

// Rebuild the exact payload at send time. No caller-supplied model URL, messages,
// catalog, credentials or child identities are trusted.
async function compose(req,read,isCurrent,env=process.env,loadPrompts){
  const {kind,action}=req
  if(action==='llmTest'){
    const {endpoint,model,testMessage}=config(env)
    requireThat(isCurrent(),'会话已结束。')
    const ok=await chat(endpoint,{
      model,stream:false,max_tokens:8,messages:[{role:'user',content:testMessage}]
    },env.WF_LLM_API_KEY,true)
    requireThat(isCurrent(),'会话已结束。')
    requireThat(ok,'已连接服务，但模型未按要求回复 OK，请检查模型配置。')
    return {connected:true}
  }
  const preview=await prepare(req,read,env,loadPrompts)
  const {settings,body,catalog,digest}=preview
  requireThat(isCurrent(),'会话已结束。')
  if(action==='llmPreview')return preview
  requireThat(body&&req.digest===digest,'需求、提示词、模型或候选版本发生变化，请重新核对发送范围。')
  if(action==='llmValidate')return verify(read,kind,req.value,catalog)
  requireThat(action==='llmGenerate'&&req.consent===true,'请先核对发送内容并确认。')
  const raw=await chat(settings.endpoint,body,env.WF_LLM_API_KEY)
  requireThat(isCurrent(),'会话已结束。')
  if(text(raw?.question)){
    strict(raw,['question'])
    return {question:raw.question.slice(0,1500)}
  }
  const value=kind==='step'?step(raw):plan(raw,catalog,kind)
  if(kind==='step')await verify(read,kind,value,catalog)
  return {value}
}

module.exports={compose}
