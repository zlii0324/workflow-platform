// Model requests stay in the main process. Existing step source is included
// only on explicit opt-in for a verified local revision. No executable tools.
const {loadRevision,selectRows,revisionData,restoreNodes,originalConstant,revisionRule}=require('./ai-revision.cjs')
const {createHash,randomUUID}=require('node:crypto')
const {llmTimeoutSeconds}=require('./local-settings.cjs')
const OFFICIAL_MAX_TOKENS=384*1024
const GATEWAY_MAX_TOKENS=16384
const MAX_REPLY_BYTES=8*1024*1024
const requireThat=(value,msg)=>{if(!value)throw Error(msg)}
const text=value=>typeof value==='string'&&value.trim().length>0
const object=value=>value&&typeof value==='object'&&!Array.isArray(value)
const strict=(value,keys)=>requireThat(object(value)&&Object.keys(value).every(k=>keys.includes(k)),'模型返回了未声明的字段，请调整要求后重试。')
const {layers,abilities,instruction}=require('./prompts.cjs')
const portTypes=['string','number','integer','boolean','array','object','null']
const fields=['name','description','scenarios','category','tags']
const stepFields=['code','input_schema','output_schema','dependencies','capabilities','timeout_seconds','platforms']
function config(env){
  const base=env.WF_LLM_BASE_URL?.trim()
  requireThat(base,'尚未配置模型。请打开「AI 访问凭证管理」填写 API 地址、模型和所需的 API Key。')
  let url
  try{url=new URL(base)}catch{throw Error('WF_LLM_BASE_URL 地址无效。')}
  const local=['127.0.0.1','localhost','[::1]'].includes(url.hostname)
  const allowed=(env.WF_LLM_ALLOWED_HOSTS||'').split(',').map(s=>s.trim().toLowerCase())
  requireThat(!url.username&&!url.password&&!url.search&&!url.hash&&
    (local?['http:','https:'].includes(url.protocol):url.protocol==='https:'&&allowed.includes(url.hostname)),
    '模型地址须为本机服务或 WF_LLM_ALLOWED_HOSTS 中明确允许的 HTTPS 主机，不能包含凭据、查询或片段。')
  const path=url.pathname.replace(/\/+$/,'')
  url.pathname=path.endsWith('/chat/completions')?path:path+'/chat/completions'
  const official=url.hostname==='api.deepseek.com'
  const requested=env.WF_LLM_MODEL?.trim()||'DeepSeek-V4.1-Flash'
  const model=official&&/^deepseek-v4\.1-flash$/i.test(requested)?'deepseek-flash':requested
  const profile=env.WF_LLM_PROFILE?.trim().toLowerCase()||'auto'
  requireThat(['auto','deepseek','compatible'].includes(profile),'WF_LLM_PROFILE 仅支持 auto、deepseek 或 compatible。')
  const flash=profile==='deepseek'||(profile==='auto'&&/(?:^|\/)deepseek-(?:v4(?:\.1)?-)?flash(?:-\d{4})?$/i.test(model))
  requireThat(/^[a-zA-Z0-9._:/-]{1,160}$/.test(model),'请检查 WF_LLM_MODEL。')
  const key=env.WF_LLM_API_KEY
  requireThat(!key||(!url.href.includes(key)&&!model.includes(key)),'模型地址和名称中不能包含鉴权密钥。')
  return {endpoint:url.href,model,flash,testMessage:'请只回复 OK。'}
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
        const format=['file','save-file'].includes(p.format)?{format:p.format}:{}
        return {id:prefix+(i+1),type:p.type,...format,required:schema.required?.includes(name)===true,matches:matchesHere}
      })
    }
    const inputs=ports(item.input_schema,'i'),outputs=ports(item.output_schema,'o')
    rows.push({score,item,wire:{matches:hits,inputs,outputs}})
  }
  // The engine lists newest versions first. Preserve that order for equal
  // scores instead of dropping a newly saved step based on its random UUID.
  return rows.sort((a,b)=>b.score-a.score)
}
async function prepare(req,read,env,loadPrompts){
  const {kind,turns}=req
  requireThat(Object.hasOwn(layers,kind),'请选择步骤、流程或助手。')
  checkTurns(turns,env)
  const settings=config(env)
  if(!turns.length)return {settings}
  const child=kind==='workflow'?'step':'workflow'
  const original=await loadRevision(req,read)
  const assistant=kind==='assistant'
  // Read both levels from the same workspace snapshot. Workflow and step
  // identifiers occupy separate namespaces, even if one library is empty.
  const items=kind==='step'?[]:await read({action:'llmCandidates',kind:child,...(assistant?{includeSteps:true}:{})})
  const rows=selectRows(rank(items,turns,child),original)
  const stepRows=assistant?selectRows(rank(items,turns,'step')):[]
  const candidates=rows.map(({wire},i)=>({resource:'r'+(i+1),...wire}))
  const catalog=rows.map(({item})=>item)
  const stepCandidates=assistant?stepRows.map(({wire},i)=>({resource:'s'+(i+1),...wire})):undefined
  const stepCatalog=stepRows.map(({item})=>item)
  const prompts=loadPrompts?await loadPrompts():[]
  requireThat(Array.isArray(prompts),'无法读取管理员提示词。')
  const extra=prompts.find(p=>p.kind===kind)?.content||''
  if(extra){
    requireThat(text(extra)&&extra.length<=2000,'管理员补充提示词格式无效。')
    checkTurns([extra],env)
  }
  const context=revisionData(original,catalog,req.includeSource,env)
  const system=instruction(kind,extra,canClarify(kind,turns,catalog))+
    (original?'\n'+revisionRule(kind,req.includeSource===true):'')
  // Preserve the configured gateway's thinking policy. Include JSON mode and
  // output budget in both the approval preview and the actual request.
  const official=new URL(settings.endpoint).hostname==='api.deepseek.com'
  const output=settings.flash?{response_format:{type:'json_object'},max_tokens:official?OFFICIAL_MAX_TOKENS:GATEWAY_MAX_TOKENS}:{}
  const timeoutSeconds=llmTimeoutSeconds(env.WF_LLM_TIMEOUT_SECONDS)
  const body={model:settings.model,stream:false,temperature:0.1,...output,messages:[
    {role:'system',content:system},
    {role:'user',content:JSON.stringify({instructions:turns,candidates,stepCandidates,original:context})}
  ]}
  // Recovery never adds a model reply, validator text or additional context.
  // Its only difference from the approved request is this fixed instruction.
  const retryInstruction='请重新生成一个完整、可解析的 JSON 方案。上次输出没有通过本机检查。禁止提问或输出 Markdown。逐项核对必填字段、端口编号、JSON 转义和输出类型。所有步骤 platforms 只能包含 windows、macos。每层 Schema（含数组 items）的 type 都必须是单个字符串，不得使用联合类型。'+
    (assistant?'没有可复用流程时，返回包含 workflow 对象的助手节点。没有可复用步骤时，在 workflow.nodes 的节点内填写完整 step 对象。禁止在助手顶层直接使用 step。':
      kind==='workflow'?'即便没有可复用候选也要返回 nodes。将缺失能力作为完整的 step 对象嵌入节点。必要时可将无法拆分的动作合并为一个完整步骤。':'')
  requireThat(Buffer.byteLength(JSON.stringify(body))+Buffer.byteLength(retryInstruction)+2<=100000,'候选参数过多，请缩小范围。')
  const refs=[...catalog,...stepCatalog].map(v=>[v.kind,v.uuid,v.version])
  const digest=createHash('sha256').update(JSON.stringify({settings,body,timeoutSeconds,retryInstruction,revision:env.llmRevision,original,refs})).digest('hex')
  return {settings,body,timeoutSeconds,catalog,...(assistant?{stepCatalog}:{}),digest,retryInstruction,original}
}
function canClarify(kind,turns,catalog){
  return turns.length===1&&(kind==='step'||kind==='assistant'&&catalog.length>0)
}
class InvalidReply extends Error{}
async function chat(endpoint,body,key,{probe=false,timeoutSeconds=15,signal}={}){
  const headers={'Content-Type':'application/json'}
  if(key)headers.Authorization='Bearer '+key
  const limit=probe?1024*1024:MAX_REPLY_BYTES
  const deadline=AbortSignal.timeout(timeoutSeconds*1000)
  const requestSignal=signal?AbortSignal.any([signal,deadline]):deadline
  const dispatcher=probe?undefined:require('./llm-agent.cjs')
  let response,bytes=0
  const chunks=[]
  try{
    response=await fetch(endpoint,{method:'POST',headers,redirect:'error',body:JSON.stringify(body),signal:requestSignal,dispatcher})
    if(response.ok){
      for await(const chunk of response.body){
        bytes+=chunk.length
        if(bytes>limit)break
        chunks.push(chunk)
      }
    }else await response.body?.cancel()
  }catch{
    if(signal?.aborted)throw Error('已停止等待模型回复。已发送的请求仍可能产生费用。')
    if(deadline.aborted)throw Error('模型请求超时（'+timeoutSeconds+' 秒）。'+(probe?'请检查模型服务。':'请检查网关或在本机配置中延长生成超时。'))
    throw Error('无法连接模型，请检查网络、模型服务与地址。')
  }
  requireThat(response.ok,'模型请求失败（HTTP '+response.status+'），请检查模型名称、授权与服务状态。')
  requireThat(bytes<=limit,'模型回复过大（超过 '+limit/1024/1024+' MiB），请缩小任务范围。')
  let choice
  try{choice=JSON.parse(Buffer.concat(chunks).toString('utf8')).choices?.[0]}catch{}
  const malformed=probe?'模型回复格式异常，请检查兼容接口。':'模型未返回有效的 JSON 方案，请补充要求后重试。'
  const content=choice?.message?.content
  requireThat(choice?.finish_reason!=='length',probe?'连接测试的回复被截断，请核对模型配置。':'模型输出被截断。请缩小步骤范围或分段编排后重试。')
  requireThat(!(key&&typeof content==='string'&&content.includes(key)),malformed)
  if(typeof content!=='string')throw new InvalidReply(malformed)
  const raw=content.trim()
  if(!raw)throw new InvalidReply(probe?malformed:'模型返回了空内容。请明确输入、输出和处理规则后重试。')
  if(probe)return /^ok[。.!！]?$/i.test(raw)
  try{return JSON.parse(raw.replace(/^`{3}(?:json)?\s*/i,'').replace(/\s*`{3}$/,''))}
  catch{throw new InvalidReply(malformed)}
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
  const {code,input_schema,output_schema,dependencies=[],capabilities=[],platforms:declared=['windows','macos'],timeout_seconds=60}=raw
  requireThat(text(code)&&object(input_schema)&&object(output_schema),'步骤缺少代码或参数定义。')
  requireThat(Array.isArray(capabilities)&&capabilities.every(v=>abilities.includes(v)),'含未知系统能力。')
  // Some models add Linux to cross-platform scripts. Narrow only that known
  // extra declaration; never promote a Linux-only step to a desktop platform.
  const platforms=Array.isArray(declared)?declared.filter(v=>v!=='linux'):[]
  requireThat(platforms.length&&platforms.every(v=>['windows','macos'].includes(v)),'支持系统应选择 Windows 或 macOS。')
  requireThat(Array.isArray(dependencies)&&dependencies.every(d=>object(d)&&text(d.name)&&text(d.version)),'依赖必须指定包名和版本。')
  return {...metadata(raw),code,input_schema,output_schema,dependencies,capabilities,platforms,timeout_seconds}
}
function withSafety(value){
  return {...step(value),confirm_required:true,idempotent:false,max_retries:0}
}
// Use the same compiler as the canvas so an outer binding refers to the
// actual exposed port of a nested workflow, including inferred aliases.
function compiled(kind,proposal,catalog){
  const {compileGraph}=require('node:fs').existsSync(require('node:path').join(__dirname,'dist','graph.cjs'))
    ?require('./dist/graph.cjs'):require('./src/graph.ts')
  const {nodes}=proposal.value
  const available=[...catalog,...(kind==='assistant'?proposal.generatedWorkflows:proposal.generatedSteps)??[]]
  const parts=nodes.map(n=>available.find(v=>v.uuid===n.uuid&&v.version===n.version))
  return {...proposal.value,...compileGraph(kind,nodes,parts)}
}
function plan(raw,catalog,kind,stepCatalog=[],nested=false){
  strict(raw,[...fields,'nodes'])
  requireThat(Array.isArray(raw.nodes)&&raw.nodes.length>=1&&raw.nodes.length<=(kind==='workflow'?100:30),'节点数量无效。')
  const children=[],depths=[],lanes=[],generatedSteps=[],generatedWorkflows=[]
  const nodes=raw.nodes.map((node,i)=>{
    strict(node,['resource','depends_on','bindings',kind==='workflow'?'step':'workflow'])
    let item
    if(node.workflow!==undefined){
      requireThat(node.resource===undefined,'节点不能同时引用候选和生成新流程。')
      const inner=plan(node.workflow,stepCatalog,'workflow',[],true)
      item={...compiled('workflow',inner,stepCatalog),uuid:randomUUID(),version:'1.0.0',kind:'workflow'}
      generatedWorkflows.push(item)
      generatedSteps.push(...inner.generatedSteps??[])
    }else if(node.step!==undefined){
      requireThat(node.resource===undefined,'节点不能同时引用候选和生成新步骤。')
      item={...withSafety(node.step),uuid:randomUUID(),version:'1.0.0',kind:'step'}
      generatedSteps.push(item)
    }else{
      const pattern=nested?/^s[1-9]\d*$/:/^r[1-9]\d*$/
      requireThat(typeof node.resource==='string'&&pattern.test(node.resource),'节点缺少合法的候选编号或'+(kind==='assistant'?'流程':'步骤')+'定义。')
      item=catalog[Number(node.resource.slice(1))-1]
      requireThat(item,'模型引用了候选列表以外的资源。')
    }
    const deps=node.depends_on??(kind==='workflow'?(i?[i]:[]):i?null:[])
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
      const from=children[b.node-1].output_schema.properties[output],to=item.input_schema.properties[field]
      requireThat((from.type===to.type||from.type==='integer'&&to.type==='number')&&to.format!=='save-file'&&
        (from.format==='file')===(to.format==='file'),'上游输出与下游参数不兼容，请检查数据类型和文件格式。')
      return [field,{source:'node',node:'n'+b.node,path:'/'+output}]
    }))
    const depth=Math.max(0,...deps.map(n=>depths[n-1]+1))
    const lane=lanes[depth]||0
    lanes[depth]=lane+1;depths.push(depth);children.push(item)
    return {id:'n'+(i+1),uuid:item.uuid,version:item.version,depends_on:deps.map(n=>'n'+n),bindings,x:132+258*depth,y:48+134*lane}
  })
  return {value:{...metadata(raw),nodes},...(generatedSteps.length?{generatedSteps}:{}),
    ...(generatedWorkflows.length?{generatedWorkflows}:{})}
}
function checkGraph(value,available,original){
  strict(value,[...fields,'nodes','outputs','input_schema','output_schema'])
  const {nodes,outputs,input_schema,output_schema}=value
  requireThat(Array.isArray(nodes)&&nodes.every(n=>available.some(v=>v.uuid===n.uuid&&v.version===n.version)),'候选版本已不可用，请重新检索。')
  for(const node of nodes){
    strict(node,['id','uuid','version','depends_on','bindings','x','y','confirm_required'])
    requireThat(Object.entries(node.bindings).every(([k,b])=>['input','node'].includes(b.source)||originalConstant(original,node,k,b)),'模型编排不能设置固定业务值。')
  }
  requireThat(object(outputs)&&Object.values(outputs).every(b=>b.source==='node'),'输出只能引用编排节点。')
  return {...metadata(value),nodes,outputs,input_schema,output_schema}
}
async function verify(read,kind,value,preview,{generatedSteps=[],generatedWorkflows=[]}={},original){
  const {catalog,stepCatalog=[]}=preview
  let payload
  requireThat(Array.isArray(generatedWorkflows)&&(!generatedWorkflows.length||kind==='assistant'),'仅允许为助手生成新流程。')
  requireThat(Array.isArray(generatedSteps)&&(!generatedSteps.length||kind==='workflow'||generatedWorkflows.length),'仅允许为流程生成新步骤。')
  for(const item of generatedSteps){
    requireThat(item.kind==='step'&&item.version==='1.0.0'&&item.confirm_required===true&&
      item.idempotent===false&&item.max_retries===0,'生成步骤必须开启执行确认并关闭重试。')
  }
  for(const workflow of generatedWorkflows){
    const {kind:layer,uuid,version,...contents}=workflow
    requireThat(layer==='workflow'&&text(uuid)&&version==='1.0.0','新流程标识或版本无效。')
    checkGraph(contents,[...stepCatalog,...generatedSteps])
  }
  if(kind==='step'){
    payload=withSafety(value)
  }else{
    const children=kind==='assistant'?generatedWorkflows:generatedSteps
    payload=checkGraph(value,[...catalog,...children],original)
  }
  const result=await read({action:'validate',spec:{...payload,kind,uuid:randomUUID(),version:'1.0.0'},
    generatedSteps,...(generatedWorkflows.length?{generatedWorkflows}:{})})
  requireThat(result?.valid===true,'本地定义校验失败，请调整方案。')
  return {valid:true}
}

// Rebuild the exact payload at send time. No caller-supplied model URL, messages,
// catalog, credentials or child identities are trusted.
async function compose(req,read,isCurrent,env=process.env,loadPrompts,signal){
  const {kind,action}=req
  if(action==='llmTest'){
    const {endpoint,model,testMessage,flash}=config(env)
    requireThat(isCurrent(),'会话已结束。')
    const ok=await chat(endpoint,{
      model,stream:false,max_tokens:8,...(flash?{thinking:{type:'disabled'}}:{}),messages:[{role:'user',content:testMessage}]
    },env.WF_LLM_API_KEY,{probe:true})
    requireThat(isCurrent(),'会话已结束。')
    requireThat(ok,'已连接服务，但模型未按要求回复 OK，请检查模型配置。')
    return {connected:true}
  }
  const {original,...preview}=await prepare(req,read,env,loadPrompts)
  const {settings,body,catalog,digest}=preview
  requireThat(isCurrent(),'会话已结束。')
  if(action==='llmPreview')return preview
  requireThat(body&&req.digest===digest,'需求、提示词、模型配置或候选版本发生变化，请重新核对发送范围。')
  if(action==='llmValidate')return verify(read,kind,req.value,preview,req,original)
  requireThat(action==='llmGenerate'&&req.consent===true,'请先核对发送内容并确认。')
  async function generate(retry){
    const messages=body.messages
    const request=retry?{...body,messages:[{role:'system',content:messages[0].content+'\n'+preview.retryInstruction},messages[1]]}:body
    requireThat(!signal?.aborted,'已取消生成。')
    const raw=await chat(settings.endpoint,request,env.WF_LLM_API_KEY,{timeoutSeconds:preview.timeoutSeconds,signal})
    requireThat(!signal?.aborted,'已取消生成。')
    requireThat(isCurrent(),'会话已结束。')
    try{
      if(text(raw?.question)){
        strict(raw,['question'])
        requireThat(!retry&&canClarify(kind,req.turns,catalog),'模型未给出完整方案，已停止追问。请明确输入、处理规则和输出后重新生成。')
        return {question:raw.question.slice(0,1500)}
      }
      if(kind==='step'){
        const value=step(raw)
        await verify(read,kind,value,preview)
        return {value}
      }
      const proposal=plan(raw,catalog,kind,preview.stepCatalog)
      if(original)proposal.value.nodes=restoreNodes(proposal.value.nodes,original)
      if(proposal.generatedWorkflows){
        // Check the complete graph in a single read-only transaction. The
        // engine validates every generated step, including its Python entry.
        await verify(read,kind,compiled(kind,proposal,catalog),preview,proposal,original)
        requireThat(isCurrent(),'会话已结束。')
        return proposal
      }
      for(const spec of proposal.generatedSteps??[]){
        requireThat(isCurrent(),'会话已结束。')
        const result=await read({action:'validate',spec})
        requireThat(result?.valid===true,'生成步骤未通过本机校验。')
      }
      return proposal
    }catch(e){throw new InvalidReply(e.message)}
  }
  try{return await generate(false)}
  catch(error){
    if(!(error instanceof InvalidReply)||req.allowRetry!==true||!isCurrent()||signal?.aborted)throw error
    return {...await generate(true),retried:true}
  }
}

module.exports={compose,config}
