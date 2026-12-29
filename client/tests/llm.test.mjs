import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {compose} from '../llm.cjs'
import {instruction} from '../prompts.cjs'

const schema={type:'object',required:['text'],properties:{text:{type:'string',description:'本机字段名称',default:'业务数据-7890'}},additionalProperties:false}
const metadata={name:'整理文本',description:'整理用户提供的中英文文本',scenarios:['文本排版']}
const step={...metadata,code:'def execute(inputs, context):\n    return {"text":inputs["text"].strip()}',input_schema:schema,output_schema:schema}
const local={uuid:'78f90ea3-96eb-4c08-86ae-07af460e6cc9',version:'1.2.3',kind:'step',...step,name:'内部客户姓名',description:'整理生产文本，见 /Users/test/private.csv',tags:['内部机密']}
async function setup(t,kind='step'){
  const calls=[],checked=[]
  let answer
  const server=createServer(async (req,res)=>{
    let raw=''
    for await(const chunk of req)raw+=chunk
    calls.push({url:req.url,key:req.headers.authorization,raw})
    if(answer==='redirect'){res.writeHead(302,{Location:'/redirect'});res.end();return}
    if(answer==='httpError'){res.writeHead(403);res.end('私有的错误正文');return}
    res.writeHead(200,{'content-type':'application/json'})
    const current=Array.isArray(answer)?answer.shift():answer
    res.end(JSON.stringify({choices:[{finish_reason:answer==='truncated'?'length':'stop',message:{content:typeof current==='string'?current:JSON.stringify(current)}}]}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const env={WF_LLM_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1',WF_LLM_API_KEY:'test-only-key-123',WF_LLM_MODEL:'local-model'}
  const run=(action,options={})=>compose({kind,action,turns:['整理文本'],...options},async payload=>{
    if(payload.action==='llmCandidates'){
      assert.equal(payload.kind,kind==='workflow'?'step':'workflow')
      return [{...local,kind:payload.kind},{...local,origin:'imported'},{...local,status:'disabled'}]
    }
    assert.equal(payload.action,'validate')
    checked.push(payload.spec)
    if(payload.spec.code==='invalid')throw Error('入口无效')
    return {valid:true}
  },()=>true,env)
  const {digest}=await run('llmPreview')
  const send=(value,options={})=>{
    answer=value
    return run('llmGenerate',{digest,consent:true,...options})
  }
  return {send,run,calls,checked,digest,env,reply:v=>{answer=v}}
}

test('未配置、非授权外部地址、路径、密钥和代码均不能发往模型',async()=>{
  const req={kind:'step',action:'llmPreview',turns:['测试需求']}
  const invoke=(env,turns=req.turns)=>compose({...req,turns},null,()=>true,env)
  await assert.rejects(invoke({}),/尚未配置/)
  for(const url of ['https://external.invalid/v1','http://allowed.invalid/v1','http://user:pw@localhost/v1','https://allowed.invalid/v1?token=hidden']){
    await assert.rejects(invoke({WF_LLM_BASE_URL:url,WF_LLM_ALLOWED_HOSTS:'allowed.invalid'}),/模型地址/)
  }
  const allowed={WF_LLM_BASE_URL:'https://allowed.invalid/v1',WF_LLM_ALLOWED_HOSTS:'allowed.invalid',WF_LLM_API_KEY:'test-secret'}
  const p=await invoke(allowed)
  assert.equal(p.settings.model,'DeepSeek-V4.1-Flash')
  assert(!JSON.stringify(p).includes('test-secret'))
  for(const prompt of ['整理 /Users/user/客户.xlsx','使用 test-secret','password=secret','def execute(inputs,context):','import pandas']){
    await assert.rejects(invoke(allowed,[prompt]),/仅描述任务/)
  }
})
test('调用兼容接口前核对授权内容，生成和校验均不写库、不执行脚本',async t=>{
  const {send,run,calls,checked,digest}=await setup(t)
  await assert.rejects(send(step,{consent:false}),/确认/)
  await assert.rejects(send(step,{turns:['另一需求']}),/发生变化/)
  assert.equal(calls.length,0)
  const {value}=await send(step,{endpoint:'https://external.invalid',body:{token:'not-used'}})
  assert.equal(calls[0].url,'/v1/chat/completions')
  assert.equal(calls[0].key,'Bearer test-only-key-123')
  assert(!calls[0].raw.includes('not-used'))
  assert.equal(JSON.parse(calls[0].raw).model,'local-model')
  assert.equal(checked[0].confirm_required,true)
  assert.equal(checked[0].max_retries,0)
  assert.equal(value.code,step.code)
  await run('llmValidate',{digest,value})
  assert.equal(calls.length,1)
  await assert.rejects(send({...step,confirm_required:false}),/未声明/)
  await assert.rejects(send({...step,code:'invalid'}),/入口无效/)
  await assert.rejects(send({...step,owner:'fake'}),/未声明/)
})
test('本地筛选和匿名端口映射冻结精确版本，不传目录、脚本、默认值或身份',async t=>{
  const {send,calls}=await setup(t,'workflow')
  const nodes=[{resource:'r1'},{resource:'r1',bindings:{i1:{node:1,field:'o1'}}}]
  const {value}=await send({...metadata,nodes})
  const posted=JSON.parse(calls[0].raw)
  const {candidates}=JSON.parse(posted.messages[1].content)
  assert.equal(candidates.length,1)
  // The fixed system prompt includes a runnable synthetic example. No source
  // from the local step belongs in either part of the request.
  assert.equal(posted.messages[0].content,instruction('workflow','',false))
  assert(!posted.messages[1].content.includes('def execute'))
  for(const term of ['本机字段名称','业务数据','private.csv','内部客户姓名','内部机密',local.uuid,local.version,local.code,'test-only-key-123'])assert(!JSON.stringify(posted).includes(JSON.stringify(term).slice(1,-1)))
  assert.equal(value.nodes[0].uuid,local.uuid)
  assert.equal(value.nodes[1].version,local.version)
  assert.deepEqual(value.nodes[1].bindings.text,{source:'node',node:'n1',path:'/text'})
  await assert.rejects(send({...metadata,nodes:[{resource:'r2'}]}),/候选列表/)
  await assert.rejects(send({...metadata,nodes:[nodes[0],{resource:'r1',depends_on:[]}]}),/流程需要/)
  await assert.rejects(send({...metadata,nodes:[nodes[0],{resource:'r1',bindings:{i1:{source:'constant',value:'x'}}}]}),/未声明/)
})
test('助手可并行后汇合，缺参可澄清，失败回复和重定向不透传',async t=>{
  const {send}=await setup(t,'assistant')
  const nodes=[[],[],[1,2]].map(depends_on=>({resource:'r1',depends_on}))
  const {value}=await send({...metadata,nodes})
  assert.deepEqual(value.nodes[2].depends_on,['n1','n2'])
  assert.notEqual(value.nodes[0].y,value.nodes[1].y)
  assert.deepEqual(await send({question:'需要哪种格式？'}),{question:'需要哪种格式？'})
  await assert.rejects(send({...metadata,nodes:[{resource:'r1',depends_on:[1]}]}),/环路/)
  await assert.rejects(send('redirect'),/无法连接/)
  await assert.rejects(send('httpError'),e=>e.message.includes('403')&&!e.message.includes('私有'))
})

test('只加载对应类别的管理员提示词，提示词更新后原预览失效',async()=>{
  const env={WF_LLM_BASE_URL:'http://127.0.0.1:9/v1'}
  const call=(req,content)=>compose({kind:'step',turns:['整理文本'],...req},null,()=>true,env,async()=>[
    {kind:'step',content},{kind:'workflow',content:'不应出现的指令'}
  ])
  const {body,digest}=await call({action:'llmPreview'},'说明适用场景')
  assert(body.messages[0].content.includes('说明适用场景'))
  assert(!body.messages[0].content.includes('不应出现的指令'))
  await assert.rejects(call({action:'llmGenerate',digest,consent:true},'修订后的指令'),/发生变化/)
  await assert.rejects(call({action:'llmPreview'},'token=secret'),/仅描述任务/)
})

test('连接测试只用配置与固定短消息，服务错误和回复不泄漏密钥',async t=>{
  const {calls,reply,env}=await setup(t)
  const forbidden=()=>assert.fail('测试不应访问候选或管理端提示词')
  const invoke=()=>compose({action:'llmTest',turns:['本机业务数据'],messages:[{content:'伪造'}]},forbidden,()=>true,env,forbidden)
  reply('OK')
  assert.deepEqual(await invoke(),{connected:true})
  assert.equal(calls.length,1)
  assert.equal(calls[0].url,'/v1/chat/completions')
  assert.equal(calls[0].key,'Bearer '+env.WF_LLM_API_KEY)
  assert.deepEqual(JSON.parse(calls[0].raw),{
    model:'local-model',stream:false,max_tokens:8,messages:[{role:'user',content:'请只回复 OK。'}]
  })
  reply('未按要求答复')
  await assert.rejects(invoke(),/未按要求回复/)
  reply(env.WF_LLM_API_KEY)
  await assert.rejects(invoke(),e=>!e.message.includes(env.WF_LLM_API_KEY)&&/回复格式异常/.test(e.message))
  reply('httpError')
  await assert.rejects(invoke(),e=>e.message.includes('403')&&!e.message.includes('错误正文'))
  await assert.rejects(compose({action:'llmTest'},forbidden,()=>false,env),/会话已结束/)
  assert.equal(calls.length,4)
})

test('Flash 使用 JSON 输出，预览与实际请求一致，兼容模式保留原请求',async t=>{
  const {env,run,send,calls,reply}=await setup(t)
  env.WF_LLM_MODEL='DeepSeek-V4.1-Flash'
  const {body,digest}=await run('llmPreview')
  assert.deepEqual(body.response_format,{type:'json_object'})
  assert.equal(body.max_tokens,16384)
  assert.ok(body.messages[0].content.includes('json'))
  await send({question:'请选择输出类型。'},{digest})
  assert.deepEqual(JSON.parse(calls.at(-1).raw),body)
  reply('OK')
  await run('llmTest')
  const probe=JSON.parse(calls.at(-1).raw)
  assert.deepEqual(probe.thinking,{type:'disabled'})
  assert.equal(probe.response_format,undefined)
  await assert.rejects(send('   ',{digest}),/空内容/)
  await assert.rejects(send('truncated',{digest}),/被截断/)
  env.WF_LLM_PROFILE='compatible'
  await assert.rejects(send(step,{digest}),/发生变化/)
  assert.equal((await run('llmPreview')).body.response_format,undefined)
  env.WF_LLM_PROFILE='deepseek'
  env.WF_LLM_MODEL='internal-route'
  assert.equal((await run('llmPreview')).body.model,'internal-route')
  assert.equal((await run('llmPreview')).body.response_format.type,'json_object')
  delete env.WF_LLM_PROFILE
  delete env.WF_LLM_MODEL
  env.WF_LLM_BASE_URL='https://api.deepseek.com'
  env.WF_LLM_ALLOWED_HOSTS='api.deepseek.com'
  const official=await run('llmPreview')
  assert.equal(official.body.model,'deepseek-flash')
  assert.equal(official.body.response_format.type,'json_object')
  assert.equal(official.body.max_tokens,393216)
})

function mockFlash(t){
  const env={WF_LLM_BASE_URL:'https://api.deepseek.com/v1',WF_LLM_ALLOWED_HOSTS:'api.deepseek.com',
    WF_LLM_MODEL:'deepseek-flash',WF_LLM_PROFILE:'auto'}
  const calls=[],message={content:JSON.stringify(step),reasoning_content:''}
  const reply={choices:[{message}]}
  t.mock.method(AbortSignal,'timeout',ms=>Object.assign(new AbortController().signal,{ms}))
  t.mock.method(globalThis,'fetch',async (endpoint,{body,signal})=>{
    calls.push({endpoint,body:JSON.parse(body),timeout:signal.ms})
    return Response.json(reply)
  })
  const read=async ({action,kind})=>{
    if(action==='llmCandidates')return [{...local,kind}]
    assert.equal(action,'validate')
    return {valid:true}
  }
  const run=(action,options)=>compose({action,kind:'step',turns:['整理文本'],...options},read,()=>true,env)
  return {env,calls,message,reply,run}
}

test('DeepSeek 官方接口的步骤、流程和助手按预览发送，生成默认等待 30 分钟',async t=>{
  const {env,calls,message,run}=mockFlash(t)
  for(const kind of ['step','workflow','assistant']){
    env.WF_LLM_PROFILE=kind==='workflow'?'deepseek':'auto'
    const {body,digest}=await run('llmPreview',{kind})
    assert.equal(body.max_tokens,393216)
    assert.deepEqual(body.response_format,{type:'json_object'})
    message.content=JSON.stringify(kind==='step'?step:{...metadata,nodes:[{resource:'r1'}]})
    const {value}=await run('llmGenerate',{kind,digest,consent:true})
    assert.equal(value.name,metadata.name)
    assert.equal(calls.at(-1).endpoint,'https://api.deepseek.com/v1/chat/completions')
    assert.equal(calls.at(-1).timeout,1800000)
    assert.deepEqual(calls.at(-1).body,body)
  }
  assert.equal(calls.length,3)
})

test('DeepSeek 官方生成允许含推理内容的 8 MiB 回复，多一个字节即拒绝',async t=>{
  const {message,reply,run}=mockFlash(t)
  const {digest}=await run('llmPreview')
  const send=()=>run('llmGenerate',{digest,consent:true})
  message.reasoning_content='x'.repeat(8*1024*1024-Buffer.byteLength(JSON.stringify(reply)))
  assert.equal((await send()).value.code,step.code)
  message.reasoning_content+='x'
  await assert.rejects(send(),/回复过大/)
})

test('DeepSeek 官方连接测试仍使用短消息、8 个 token、15 秒和 1 MiB 限制',async t=>{
  const {env,calls,message,run}=mockFlash(t)
  env.WF_LLM_TIMEOUT_SECONDS='3600'
  message.content='OK'
  assert.deepEqual(await run('llmTest'),{connected:true})
  assert.equal(calls[0].timeout,15000)
  assert.deepEqual(calls[0].body,{model:'deepseek-flash',stream:false,max_tokens:8,
    thinking:{type:'disabled'},messages:[{role:'user',content:'请只回复 OK。'}]})
  message.reasoning_content='x'.repeat(1024*1024)
  await assert.rejects(run('llmTest'),/回复过大/)
})

test('DeepSeek 自定义网关和官方兼容模式保留原生成参数，也支持长时间、大回复',async t=>{
  const {env,calls,message,run}=mockFlash(t)
  for(const [host,profile,maxTokens] of [['gateway.invalid','deepseek',16384],['api.deepseek.com','compatible',undefined]]){
    env.WF_LLM_BASE_URL='https://'+host
    env.WF_LLM_ALLOWED_HOSTS=host
    env.WF_LLM_PROFILE=profile
    const {body,digest}=await run('llmPreview')
    assert.equal(body.max_tokens,maxTokens)
    assert.deepEqual(body.response_format,profile==='compatible'?undefined:{type:'json_object'})
    message.reasoning_content='x'.repeat(1024*1024)
    const {value}=await run('llmGenerate',{digest,consent:true})
    assert.equal(value.code,step.code)
    assert.equal(calls.at(-1).endpoint,'https://'+host+'/chat/completions')
    assert.equal(calls.at(-1).timeout,1800000)
    assert.deepEqual(calls.at(-1).body,body)
  }
})

test('内网生成超时按秒设置，可覆盖默认值，支持 60 秒至 1 小时',async t=>{
  const {env,calls,run}=mockFlash(t)
  env.WF_LLM_BASE_URL='http://localhost/v1'
  env.WF_LLM_PROFILE='compatible'
  for(const [raw,seconds] of [['',1800],['60',60],['2700',2700],['3600',3600]]){
    env.WF_LLM_TIMEOUT_SECONDS=raw
    const {digest,timeoutSeconds}=await run('llmPreview')
    assert.equal(timeoutSeconds,seconds)
    await run('llmGenerate',{digest,consent:true})
    assert.equal(calls.at(-1).timeout,seconds*1000)
  }
  for(const raw of ['59','3601','60.5','3600s']){
    env.WF_LLM_TIMEOUT_SECONDS=raw
    await assert.rejects(run('llmPreview'),/WF_LLM_TIMEOUT_SECONDS/)
  }
  assert.equal(calls.length,4)
})

test('用户停止等待与模型超时分别提示，均不会自动重发',async t=>{
  const env={WF_LLM_BASE_URL:'http://localhost/v1',WF_LLM_TIMEOUT_SECONDS:'3600'}
  const run=(action,options,signal)=>compose({action,kind:'step',turns:['整理文本'],...options},null,()=>true,env,null,signal)
  const {digest}=await run('llmPreview')
  const cancel=new AbortController(),deadline=new AbortController()
  const sources=[cancel,deadline]
  t.mock.method(AbortSignal,'timeout',()=>deadline.signal)
  const post=t.mock.method(globalThis,'fetch',async (_,{signal})=>{
    sources.shift().abort()
    signal.throwIfAborted()
    return Response.json({})
  })
  const send=signal=>run('llmGenerate',{digest,consent:true,allowRetry:true},signal)
  await assert.rejects(send(cancel.signal),/停止等待/)
  await assert.rejects(send(new AbortController().signal),/超时.*3600/)
  assert.equal(post.mock.callCount(),2)
})

test('三类管理员模板与内置规则不重复，格式示例符合客户端协议',async t=>{
  const {examples,guidance}=await import('../prompts.cjs')
  const {compileGraph}=await import('../src/graph.ts')
  const {send}=await setup(t)
  assert.deepEqual((await send(examples.step)).value,examples.step)
  for(const [kind,content] of Object.entries(guidance)){
    assert.ok(content.length<=2000)
    const {env,reply}=await setup(t,kind)
    const field={type:'integer',description:'端口类型'}
    const ports=names=>({type:'object',properties:Object.fromEntries(names.map(n=>[n,field])),required:names,additionalProperties:false})
    const get=async({kind:layer})=>[1,2,3].map(i=>({
      ...local,kind:layer,uuid:'test-'+i,name:'合成资源',description:'检查绑定',
      input_schema:ports(i===2&&kind==='assistant'?['left','right']:['text']),
      output_schema:ports(['result'])
    }))
    const run=(action,extra)=>compose({action,kind,turns:['校验'],...extra},get,()=>true,env,async()=>[{kind,content}])
    const {body,digest,catalog}=await run('llmPreview')
    const system=body.messages[0].content
    assert.equal(system.split(content).length,2)
    assert.equal(system.split(JSON.stringify(examples[kind])).length,2)
    assert.ok(system.includes('{"question":'))
    if(kind==='step')continue
    reply(examples[kind])
    const {value}=await run('llmGenerate',{consent:true,digest})
    const nodes=value.nodes
    const graph=compileGraph(kind,nodes,nodes.map(n=>catalog.find(r=>r.uuid===n.uuid)))
    const end=graph.nodes.at(-1)
    assert.deepEqual(end.depends_on,kind==='workflow'?['n1']:['n1','n2'])
    if(kind==='assistant')assert.equal(end.bindings.right.node,'n2')
    else assert.equal(end.bindings.text.node,'n1')
  }
})

test('文件编排预览只传 file 和 save-file 类型标记，不带本机路径、默认值或扩展名清单',async()=>{
  const env={WF_LLM_BASE_URL:'http://127.0.0.1:9/v1'}
  const prop={type:'string',description:'输入文件',format:'file',accept:['.private'],default:'/private/local.xlsx'}
  const read=async()=>[{...local,input_schema:{type:'object',properties:{source:prop,target:{...prop,format:'save-file'}}}}]
  const {body}=await compose({kind:'workflow',action:'llmPreview',turns:['整理表格']},read,()=>true,env)
  const wire=body.messages[1].content
  assert.deepEqual(JSON.parse(wire).candidates[0].inputs.map(p=>p.format),['file','save-file'])
  assert.doesNotMatch(wire,/private|local.xlsx|"source"|"target"/)
})

test('空步骤库可生成多步工作流，步骤仅在本机分配身份并强制确认',async t=>{
  const {compileGraph}=await import('../src/graph.ts')
  const {env,reply,calls}=await setup(t,'workflow')
  const checked=[]
  const run=(action,params={})=>compose({kind:'workflow',turns:['整理标题，输出处理结果'],action,...params},async payload=>{
    if(payload.action==='llmCandidates')return []
    assert.equal(payload.action,'validate')
    checked.push(payload)
    return {valid:true}
  },()=>true,env)
  const {digest,catalog,body}=await run('llmPreview')
  assert.deepEqual(catalog,[])
  assert.match(body.messages[0].content,/补齐/)
  const upper={...step,name:'统一标题大小写',code:'def execute(inputs, context):\n    return {"text":inputs["text"].upper()}'}
  const nodes=[{step},{step:upper,bindings:{i1:{node:1,field:'o1'}}}]
  reply({...metadata,nodes})
  const {value,generatedSteps}=await run('llmGenerate',{digest,consent:true})
  assert.equal(generatedSteps.length,2)
  assert.notEqual(generatedSteps[0].uuid,generatedSteps[1].uuid)
  assert.ok(generatedSteps.every((s,i)=>s.uuid===value.nodes[i].uuid&&s.version==='1.0.0'&&s.confirm_required&&!s.idempotent&&!s.max_retries))
  assert.ok(!('step' in value.nodes[0]))
  assert.equal(checked.length,2)
  const graph=compileGraph('workflow',value.nodes,generatedSteps)
  await run('llmValidate',{digest,value:{...value,...graph},generatedSteps})
  assert.deepEqual(checked.at(-1).generatedSteps,generatedSteps)
  assert.equal(calls.length,1)
  assert.doesNotMatch(calls[0].raw,/业务数据-7890/)
  await assert.rejects(run('llmValidate',{digest,value:{...value,...graph}}),/候选版本/)
  reply({...metadata,nodes:[{step:{...step,uuid:local.uuid}}]})
  await assert.rejects(run('llmGenerate',{digest,consent:true}),/未声明/)
})

test('混合本机构件和新步骤，拒绝越权、非法映射、未校验代码',async t=>{
  const {send}=await setup(t,'workflow')
  const binding={i1:{node:1,field:'o1'}}
  const {value,generatedSteps}=await send({...metadata,nodes:[{resource:'r1'},{step,bindings:binding}]})
  assert.equal(generatedSteps.length,1)
  assert.equal(value.nodes[0].uuid,local.uuid)
  assert.deepEqual(value.nodes[1].bindings.text,{source:'node',node:'n1',path:'/text'})
  await assert.rejects(send({...metadata,nodes:[{resource:'r1',step}]}),/不能同时/)
  await assert.rejects(send({...metadata,nodes:[{step:{...step,code:'invalid'}}]}),/入口无效/)
  const file={...schema,properties:{text:{type:'string',format:'save-file',description:'另存为'}}}
  await assert.rejects(send({...metadata,nodes:[{resource:'r1'},{step:{...step,input_schema:file},bindings:binding}]}),/不兼容/)
  const assistant=await setup(t,'assistant')
  await assert.rejects(assistant.send({...metadata,nodes:[{step,depends_on:[]}]}),/未声明/)
})

test('用户允许后最多重生成一次，重复澄清、接口故障与会话失效不形成循环',async t=>{
  const {env,calls,reply}=await setup(t,'workflow')
  const run=async(kind,turns,allowRetry=true,isCurrent=()=>true)=>{
    const request={kind,turns}
    const read=async p=>p.action==='llmCandidates'?[]:{valid:true}
    const {digest}=await compose({...request,action:'llmPreview'},read,isCurrent,env)
    return compose({...request,action:'llmGenerate',consent:true,digest,allowRetry},read,isCurrent,env)
  }
  reply({question:'A 还是 B？'})
  await assert.rejects(run('workflow',['处理报表']),/停止追问/)
  assert.equal(calls.length,2)
  assert.match(calls[1].raw,/禁止提问/)
  assert.doesNotMatch(calls[1].raw,/A 还是 B/)
  assert.deepEqual(await run('step',['处理报表']),{question:'A 还是 B？'})
  await assert.rejects(run('step',['处理报表','只整理文本']),/停止追问/)
  assert.equal(calls.length,5)
  reply('空白回复')
  await assert.rejects(run('step',['整理文本'],false),/JSON/)
  assert.equal(calls.length,6)
  reply('httpError')
  await assert.rejects(run('step',['整理文本']),/HTTP 403/)
  assert.equal(calls.length,7)
  reply('wrong')
  await assert.rejects(run('step',['整理文本'],true,()=>calls.length<8),/JSON|会话已结束/)
  assert.equal(calls.length,8)
})

test('无效方案自动恢复时不泄露错误文本，检查授权范围与候选刷新',async t=>{
  const {env,calls,reply}=await setup(t,'workflow')
  let entries=[]
  const read=async p=>p.action==='llmCandidates'?entries:{valid:true}
  const run=(action,params={})=>compose({kind:'workflow',turns:['整理文本'],action,...params},read,()=>true,env)
  const {digest}=await run('llmPreview')
  entries=[{...local,name:'最新步骤',uuid:'zzz'},...Array.from({length:25},(_,i)=>({...local,uuid:'other-'+i}))]
  await assert.rejects(run('llmGenerate',{digest,consent:true}),/发生变化/)
  assert.equal(calls.length,0)
  const fresh=await run('llmPreview')
  assert.equal(fresh.catalog[0].name,'最新步骤')
  assert.equal(fresh.catalog.length,20)
  reply([{question:'请在本地创建步骤或选择 A/B。'},{...metadata,nodes:[{step}]}])
  const result=await run('llmGenerate',{digest:fresh.digest,consent:true,allowRetry:true})
  assert.equal(result.retried,true)
  assert.equal(result.generatedSteps.length,1)
  assert.equal(calls.length,2)
  assert.doesNotMatch(calls[1].raw,/请在本地创建步骤|最新步骤/)
  const second=JSON.parse(calls[1].raw)
  const approved=structuredClone(fresh.body)
  approved.messages[0].content+='\n'+fresh.retryInstruction
  assert.deepEqual(second,approved)
})

test('Enter 只在首次按下发送，Shift+Enter 和输入法确认保持原行为',async()=>{
  const {sendKey}=await import('../src/composeKeys.ts')
  const simulate=patch=>{
    let prevented=0,sent=0
    sendKey({key:'Enter',preventDefault(){prevented++},...patch},()=>sent++)
    return [prevented,sent]
  }
  assert.deepEqual(simulate({}),[1,1])
  assert.deepEqual(simulate({repeat:true}),[1,0])
  for(const patch of [{shiftKey:true},{isComposing:true},{keyCode:229},{key:'a'}])
    assert.deepEqual(simulate(patch),[0,0])
})
