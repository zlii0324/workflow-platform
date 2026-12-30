import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {compose} from '../llm.cjs'
import {compileGraph} from '../src/graph.ts'

const turns=['统计记录数量','将结果整理成文字']
const meta=name=>({name,description:'执行'+name+'操作。',scenarios:['生成日报'],category:'统计',tags:['日报']})
const schema=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false})
const integer={type:'integer',description:'数量'}
const text={type:'string',description:'文字'}
const rows=key=>({type:'array',description:'记录',items:schema({[key]:integer})})
const source={
  kind:'step',uuid:randomUUID(),version:'8.7.65',...meta('内部读取操作'),code:'private_source',
  input_schema:schema({private_input:{...text,default:'private_value'}}),
  output_schema:schema({private_rows:rows('private_count')})
}
const sum={...meta('汇总数量'),input_schema:schema({rows:rows('wf_key_1')}),output_schema:schema({count:integer})}
const format={...meta('生成文字'),input_schema:schema({count:integer}),output_schema:schema({report:text})}
const implementation=body=>({
  code:'def execute(inputs, context):\n    '+body,
  dependencies:[],platforms:['windows','macos'],timeout_seconds:30,capabilities:[]
})
const add=implementation("return {'count': sum(row['wf_key_1'] for row in inputs['rows'])}  # first_body")
const report=implementation("return {'report': str(inputs['count'])}  # second_body")
const after=node=>({depends_on:[node],bindings:{i1:{node,field:'o1'}}})
const plan={...meta('日报助手'),nodes:[{depends_on:[],bindings:{},workflow:{...meta('编写日报'),nodes:[
  {resource:'s1',depends_on:[],bindings:{}},{step:sum,...after(1)},{step:format,...after(2)}
]}}]}

async function setup(t,kind='assistant',items=[source]){
  const state={calls:[],checks:[],progress:[],controller:new AbortController()}
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    state.calls.push(JSON.parse(options.body))
    const content=JSON.stringify(state.answers.shift())
    return Response.json({choices:[{message:{content}}]})
  })
  const read=async payload=>{
    if(payload.action==='llmCandidates')return items
    assert.ok(['llmContracts','validate'].includes(payload.action),'只可读取候选和校验，不能保存或运行')
    state.checks.push({...structuredClone(payload),afterCalls:state.calls.length})
    return state.check?.(payload)??{valid:true,diagnostic:'private_diagnostic'}
  }
  const run=(action,options)=>compose({kind,action,turns,progressive:true,...options},read,()=>true,
    {WF_LLM_BASE_URL:'http://127.0.0.1:1/v1',WF_LLM_API_KEY:'private_credential'},undefined,
    state.controller.signal,event=>state.progress.push(structuredClone(event)))
  const preview=await run('llmPreview')
  const send=(answers,options={})=>{
    state.answers=[...answers]
    return run('llmGenerate',{digest:preview.digest,consent:true,...options})
  }
  return {state,preview,run,send}
}

test('渐进式助手先校验接口，再逐步实现和校验，匿名字段只在本机还原',async t=>{
  const {state,preview,run,send}=await setup(t)
  assert.equal(preview.progressive.maxCalls,13)
  const wire=JSON.parse(preview.body.messages[1].content)
  assert.deepEqual(wire.stepCandidates[0].outputs[0].shape.items.required,['wf_key_1'])
  const result=await send([plan,add,report])
  assert.deepEqual(result.stages,{calls:3,steps:2,workflows:1})
  assert.equal(state.calls.length,3)
  assert.deepEqual(state.calls[0],preview.body)
  for(const [i,contract] of [sum,format].entries()){
    const {messages}=state.calls[i+1]
    assert.deepEqual(messages.map(m=>m.role),['system','user'])
    assert.equal(messages[0].content,preview.progressive.implementationInstruction)
    assert.deepEqual(JSON.parse(messages[1].content),{instructions:turns,contract})
  }
  for(const marker of ['private_',source.name,source.uuid,source.version,'first_body','second_body','x-wf-alias'])
    assert.ok(!JSON.stringify(state.calls).includes(marker),marker)
  const {generatedSteps:steps,generatedWorkflows:[flow],value}=result
  assert.deepEqual(steps.map(s=>s.code),[add.code,report.code])
  assert.ok(steps.every(s=>s.confirm_required===true&&s.max_retries===0&&s.idempotent===false))
  assert.deepEqual(flow.nodes.map(n=>n.uuid),[source.uuid,...steps.map(s=>s.uuid)])
  assert.equal(flow.nodes[1].bindings.rows.path,'/private_rows')
  const fields=steps[0].input_schema.properties.rows.items
  assert.deepEqual(fields.required,['private_count'])
  assert.equal(fields.properties.private_count['x-wf-alias'],'wf_key_1')
  assert.deepEqual(state.checks.map(c=>[c.spec?.kind??c.action,c.afterCalls]),[
    ['llmContracts',1],['step',2],['step',3],['assistant',3]
  ])
  assert.deepEqual(state.checks[0].contracts,steps.map(({input_schema,output_schema})=>({input_schema,output_schema})))
  assert.deepEqual(state.checks.slice(1,3).map(c=>c.spec.code),[add.code,report.code])
  assert.deepEqual(state.checks.at(-1).generatedSteps,steps)
  assert.deepEqual(state.checks.at(-1).generatedWorkflows,[flow])
  assert.deepEqual(state.progress.map(p=>[p.phase,p.calls,p.completed,p.total]),[
    ['plan',1,0,0],['validate',1,0,2],['implement',2,0,2],['validate',2,0,2],
    ['implement',3,1,2],['validate',3,1,2],['assemble',3,2,2]
  ])
  const compiled={...value,...compileGraph('assistant',value.nodes,[flow])}
  await run('llmValidate',{digest:preview.digest,...result,value:compiled})
  assert.equal(state.calls.length,3)
})

test('渐进式生成在实现前检查循环，保留助手流程间隔，不把调度字段传给脚本模型',async t=>{
  const {state,send}=await setup(t)
  const pipeline=structuredClone(plan)
  pipeline.nodes[0].loop={interval_seconds:0}
  await assert.rejects(send([pipeline]),/规划.*间隔/)
  assert.equal(state.checks.length,0)
  pipeline.nodes[0].loop={interval_seconds:7}
  pipeline.nodes[0].workflow.nodes[0].loop={}
  await assert.rejects(send([pipeline]),/规划.*未声明/)
  delete pipeline.nodes[0].workflow.nodes[0].loop
  const result=await send([pipeline,add,report])
  const loop={count:0,interval_seconds:7}
  assert.deepEqual(result.value.nodes[0].loop,loop)
  assert.deepEqual(state.checks.at(-1).spec.nodes[0].loop,loop)
  for(const call of state.calls.slice(-2))assert.doesNotMatch(call.messages[1].content,/interval_seconds/)
})

test('渐进式生成只在助手层保留循环组，组配置冲突时不请求脚本实现',async t=>{
  const flow={...source,kind:'workflow',input_schema:schema({report:text}),output_schema:schema({result:text})}
  const {state,send}=await setup(t,'assistant',[source,flow])
  const pipeline=structuredClone(plan)
  const loop={group:'daily_batch',count:0,interval_seconds:15}
  pipeline.nodes[0].loop=loop
  pipeline.nodes.push({resource:'r1',...after(1),loop:{...loop,count:3}})
  await assert.rejects(send([pipeline]),/规划.*循环组/)
  assert.equal(state.calls.length,1)
  assert.equal(state.checks.length,0)
  pipeline.nodes[1].loop=loop
  const result=await send([pipeline,add,report])
  assert.deepEqual(result.value.nodes.map(n=>n.loop),[loop,loop])
  assert.deepEqual(state.checks.at(-1).spec.nodes.map(n=>n.loop),[loop,loop])
  for(const call of state.calls.slice(-2))assert.doesNotMatch(call.messages[1].content,/daily_batch|interval_seconds/)
})

test('计划中候选的嵌套字段类型不符，在请求实现之前拦截',async t=>{
  const {state,send}=await setup(t)
  const invalid=structuredClone(plan)
  invalid.nodes[0].workflow.nodes[1].step.input_schema.properties.rows.items.properties.wf_key_1.type='string'
  await assert.rejects(send([invalid,add,report],{allowRetry:true}),/规划.*private_count.*integer.*string/)
  assert.equal(state.calls.length,1)
  assert.equal(state.checks.length,0)
})

test('多流程逐个实现缺口，跨流程连线只传递首个流程的最终输出',async t=>{
  const {state,send}=await setup(t)
  const pipeline=structuredClone(plan)
  pipeline.nodes[0].workflow.nodes.pop()
  const normalize={...meta('清理文字'),input_schema:schema({report:text}),output_schema:schema({result:text})}
  pipeline.nodes.push({...after(1),workflow:{
    ...meta('输出报告'),nodes:[{step:format,depends_on:[],bindings:{}},{step:normalize,...after(1)}]
  }})
  const clean=implementation("return {'result': inputs['report'].strip()}")
  const {stages,generatedWorkflows:flows,generatedSteps:steps}=await send([pipeline,add,report,clean])
  assert.deepEqual(stages,{calls:4,workflows:2,steps:3})
  assert.deepEqual(steps.map(s=>s.code),[add.code,report.code,clean.code])
  assert.deepEqual(flows.map(f=>f.nodes.map(n=>n.uuid)),[[source.uuid,steps[0].uuid],[steps[1].uuid,steps[2].uuid]])
  const full=state.checks.at(-1).spec
  assert.deepEqual(full.input_schema.required,['private_input'])
  assert.deepEqual(full.output_schema.required,['result'])
  assert.deepEqual(full.nodes[1].bindings.count,{source:'node',node:'n1',path:'/count'})
  assert.deepEqual(flows[1].nodes[1].bindings.report,{source:'node',node:'n1',path:'/report'})
  assert.deepEqual(state.calls.slice(1).map(c=>JSON.parse(c.messages[1].content).contract),[sum,format,normalize])
  assert.deepEqual(state.checks.map(check=>check.afterCalls),[1,2,3,4,4])
})

test('全复用只请求一次，区分现成流程与只需新编排的流程',async t=>{
  const flow={...source,kind:'workflow',uuid:randomUUID()}
  const {send,state}=await setup(t,'assistant',[source,flow])
  const reuse=resource=>({resource,depends_on:[],bindings:{}})
  const existing=await send([{...meta('复用流程'),nodes:[reuse('r1')]}])
  assert.deepEqual(existing.stages,{calls:1,steps:0,workflows:0})
  assert.equal(existing.value.nodes[0].uuid,flow.uuid)
  const wrapped=await send([{...meta('复用步骤'),nodes:[{
    workflow:{...meta('统计流程'),nodes:[reuse('s1')]},depends_on:[],bindings:{}
  }]}])
  assert.deepEqual(wrapped.stages,{calls:1,steps:0,workflows:1})
  assert.equal(wrapped.generatedWorkflows[0].nodes[0].uuid,source.uuid)
  assert.equal(state.calls.length,2)
})

test('规划示例可直接通过复用校验，同类单键包装不绕过内容或同级字段检查',async t=>{
  const next={...source,uuid:randomUUID()}
  const {preview,state,send}=await setup(t,'assistant',[source,next])
  const example=preview.body.messages[0].content.split('\n').find(line=>line.startsWith('{')&&line.includes('"workflow":'))
  const root=JSON.parse(example)
  for(const response of [root,{assistant:root}]){
    const result=await send([response])
    assert.deepEqual(result.stages,{calls:1,steps:0,workflows:1})
    assert.equal(result.generatedWorkflows[0].nodes[0].uuid,next.uuid)
  }
  for(const extra of [{assistant:root,version:1},{assistant:{...root,inputs:{}}},{workflow:root}])
    await assert.rejects(send([extra]),/助手定义.*未声明/)
  assert.equal(state.calls.length,5)
  assert.equal(state.checks.length,2)
})

test('规划字段诊断标明流程、节点和已知协议字段，隐藏任意字段名和字段值',async t=>{
  const {state,send}=await setup(t)
  const invalid=structuredClone(plan)
  Object.assign(invalid.nodes[0].workflow.nodes[0],{type:'private_value',private_key:'secret_value'})
  await assert.rejects(send([invalid]),error=>{
    assert.match(error.message,/规划.*已请求 1 次.*第 1 个流程.*第 1 个节点.*2 个未声明.*type.*resource/)
    assert.doesNotMatch(error.message,/private_|secret_value/)
    return true
  })
  assert.equal(state.calls.length,1)
  assert.equal(state.checks.length,0)
})

test('步骤生成绑定已核对的模式和接口，禁止把实现混入计划或改写接口',async t=>{
  const {preview,send,run,state}=await setup(t,'step',[])
  assert.equal(preview.progressive.maxCalls,2)
  const direct=await run('llmPreview',{progressive:false})
  assert.notEqual(preview.digest,direct.digest)
  await assert.rejects(send([],{progressive:false}))
  await assert.rejects(send([],{digest:direct.digest}))
  await assert.rejects(send([],{consent:false}))
  assert.equal(state.calls.length,0)
  await assert.rejects(send([{...format,...report}],{allowRetry:true}))
  assert.equal(state.calls.length,1)
  await assert.rejects(send([format,{...report,input_schema:schema({other:integer})}],{allowRetry:true}))
  assert.equal(state.calls.length,3)
  const result=await send([format,report])
  assert.deepEqual(result.stages,{calls:2,steps:1,workflows:0})
  assert.equal(result.value.code,report.code)
  assert.deepEqual(result.value.input_schema,format.input_schema)
  await run('llmValidate',{digest:preview.digest,value:result.value})
  assert.equal(state.calls.length,5)
})

test('独立步骤的规划不得在数组记录里注入本机字段别名',async t=>{
  const {send,state}=await setup(t,'step',[])
  const records=rows('count')
  records.items.properties.count={...integer,'x-wf-alias':'wf_key_1'}
  const injected={...sum,input_schema:schema({rows:records})}
  await assert.rejects(send([injected,add]),/规划/)
  assert.equal(state.calls.length,1)
  assert.equal(state.checks.length,0)
})

test('实现回复须明确提供代码、依赖、系统、超时和能力，任何一项缺失都不补默认值',async t=>{
  const {send,state}=await setup(t,'step',[])
  for(const field of ['code','dependencies','platforms','timeout_seconds','capabilities']){
    const partial={...report}
    delete partial[field]
    await assert.rejects(send([format,partial],{allowRetry:true}),/第 1 个新步骤/,field)
  }
  assert.equal(state.calls.length,10)
  assert.deepEqual(state.checks.map(c=>c.action),Array(5).fill('llmContracts'))
})

test('接口或任一步实现校验失败立即停止，不把诊断发往模型或自动重试',async t=>{
  const {send,state}=await setup(t)
  state.check=payload=>({valid:payload.action!=='llmContracts'})
  await assert.rejects(send([plan,add,report],{allowRetry:true}))
  assert.equal(state.calls.length,1)
  state.check=payload=>{
    if(payload.spec?.kind==='step')throw Error('private_diagnostic')
    return {valid:true}
  }
  await assert.rejects(send([plan,add,report],{allowRetry:true}))
  assert.equal(state.calls.length,3)
  assert.equal(state.checks.at(-1).spec.code,add.code)
  state.check=payload=>({valid:payload.spec?.code!==report.code})
  await assert.rejects(send([plan,add,report],{allowRetry:true}))
  assert.equal(state.calls.length,6)
  assert.equal(state.checks.at(-1).spec.code,report.code)
  assert.ok(!JSON.stringify(state.calls).includes('private_diagnostic'))
})

test('首个实现校验期间取消，后续步骤和总装不再执行',async t=>{
  const {send,state}=await setup(t)
  state.check=payload=>{
    if(payload.spec?.kind==='step')state.controller.abort()
    return {valid:true}
  }
  await assert.rejects(send([plan,add,report]),/取消|停止/)
  assert.equal(state.calls.length,2)
  assert.equal(state.checks.at(-1).spec.code,add.code)
})

test('流程需生成超过 12 个步骤时先停止，恰好 12 个时共请求 13 次',async t=>{
  const {preview,send,state}=await setup(t,'workflow',[])
  assert.equal(preview.progressive.maxCalls,13)
  const chain=n=>({...meta('连续计数'),nodes:Array.from({length:n},(_,i)=>({
    step:{...meta('计数'+i),input_schema:schema({count:integer}),output_schema:schema({count:integer})},
    ...(i?after(i):{depends_on:[],bindings:{}})
  }))})
  await assert.rejects(send([chain(13)],{allowRetry:true}))
  assert.equal(state.calls.length,1)
  assert.ok(!state.checks.some(c=>c.spec))
  const result=await send([chain(12),...Array(12).fill(implementation('return inputs'))])
  assert.deepEqual(result.stages,{calls:13,steps:12,workflows:0})
  assert.equal(result.generatedSteps.length,12)
  assert.equal(state.calls.length,14)
})
