import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {compose} from '../llm.cjs'
import {examples} from '../prompts.cjs'
import {compileGraph} from '../src/graph.ts'

const meta={name:'整理文本',description:'将输入的文本规范化。',scenarios:['统一显示格式']}
const schema=(...keys)=>({type:'object',required:keys,additionalProperties:false,
  properties:Object.fromEntries(keys.map(k=>[k,{type:'string',description:'说明'}]))})
const inline=(nodes=[{step:examples.step}])=>({workflow:{...meta,nodes},depends_on:[],bindings:{}})
const proposal=(...nodes)=>({...meta,nodes})
const mapping=(node=1)=>({node,field:'o1'})
const local=kind=>({
  kind,version:'8.7.65',uuid:randomUUID(),name:'内部资源名称',description:'内部描述',scenarios:['内部场景'],
  input_schema:schema('private_input'),output_schema:schema('private_output')
})

async function setup(t,items=[]){
  const state={answers:[],calls:[],checked:[],current:true,valid:true}
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    state.calls.push(JSON.parse(options.body))
    const content=JSON.stringify(state.answers.shift())
    return Response.json({choices:[{message:{content}}]})
  })
  const read=async payload=>{
    if(payload.action==='llmCandidates'){
      assert.deepEqual(payload,{action:'llmCandidates',kind:'workflow',includeSteps:true})
      return items
    }
    assert.equal(payload.action,'validate','仅允许读取和校验，不允许保存或执行')
    state.checked.push(payload)
    return {valid:state.valid}
  }
  const run=(action,options)=>compose({action,kind:'assistant',turns:['统一标题格式'],...options},read,()=>state.current,
    {WF_LLM_BASE_URL:'http://127.0.0.1:1/v1',WF_LLM_API_KEY:'only-for-testing'})
  const preview=await run('llmPreview')
  const send=(answer,options={})=>{
    state.answers=Array.isArray(answer)?answer:[answer]
    return run('llmGenerate',{consent:true,digest:preview.digest,...options})
  }
  const validate=proposal=>run('llmValidate',{digest:preview.digest,...proposal})
  return {state,preview,send,validate,wire:JSON.parse(preview.body.messages[1].content)}
}

test('空库直接生成助手、流程、两步脚本，按依赖顺序编译后整体校验',async t=>{
  const {state,preview,send,wire,validate}=await setup(t)
  assert.deepEqual(preview.catalog,[])
  assert.deepEqual(preview.stepCatalog,[])
  assert.deepEqual(wire.candidates,[])
  assert.deepEqual(wire.stepCandidates,[])
  assert.match(preview.body.messages[0].content,/workflow\.nodes|workflow 含/)
  const upper={...examples.step,name:'转大写',code:'def execute(inputs, context):\n    return {"result":inputs["text"].upper()}'}
  const answer=proposal(inline([{step:examples.step},{step:upper,bindings:{i1:mapping()}}]))
  const result=await send(answer)
  const {value,generatedWorkflows,generatedSteps}=result
  assert.equal(generatedWorkflows.length,1)
  assert.equal(generatedSteps.length,2)
  const [flow]=generatedWorkflows
  assert.equal(new Set([flow,...generatedSteps].map(x=>x.uuid)).size,3)
  assert.equal(value.nodes[0].uuid,flow.uuid)
  assert(!('workflow' in value.nodes[0]))
  assert.equal(flow.kind,'workflow')
  assert.equal(flow.version,'1.0.0')
  assert.deepEqual(flow.nodes.map(n=>n.uuid),generatedSteps.map(s=>s.uuid))
  assert.ok(generatedSteps.every(s=>s.kind==='step'&&s.version==='1.0.0'&&s.confirm_required&&!s.idempotent&&!s.max_retries))
  assert.deepEqual(flow.nodes[1].bindings.text,{source:'node',node:'n1',path:'/result'})
  assert.deepEqual(flow.input_schema.required,['text'])
  assert.deepEqual(flow.output_schema.required,['result'])
  const graph=compileGraph('assistant',value.nodes,[flow])
  assert.equal(state.checked.length,1)
  const checked=state.checked[0]
  assert.equal(checked.spec.kind,'assistant')
  assert.deepEqual(checked.spec.nodes,graph.nodes)
  assert.deepEqual(checked.generatedSteps,generatedSteps)
  assert.deepEqual(checked.generatedWorkflows,generatedWorkflows)
  const compiled={...result,value:{...value,...graph}}
  await validate(compiled)
  assert.equal(state.checked.length,2)
  assert.deepEqual(state.calls,[preview.body])
  for(const mutate of [
    p=>{p.generatedSteps[0].confirm_required=false},
    p=>{p.generatedWorkflows[0].nodes[0].uuid=randomUUID()},
    p=>{p.generatedWorkflows[0].nodes[0].bindings.text={source:'constant',value:'业务常量'}},
    p=>{p.generatedWorkflows[0].outputs.result={source:'constant',value:'业务常量'}},
    p=>{p.value.nodes[0].uuid=p.generatedSteps[0].uuid},
    p=>{delete p.generatedWorkflows}
  ]){
    const tampered=structuredClone(compiled)
    mutate(tampered)
    await assert.rejects(validate(tampered))
  }
  assert.equal(state.checked.length,2)
})

test('本机仅有步骤时复用 s1，工作流与步骤候选分离，两层均不上传名称、参数、路径和代码',async t=>{
  const step=local('step')
  step.input_schema.properties.private_input.default='/Users/test/private.xlsx'
  step.code='private_source'
  const items=[step,{...local('step'),origin:'imported'},{...local('workflow'),status:'disabled'}]
  const {preview,wire,send,state}=await setup(t,items)
  assert.deepEqual(wire.candidates,[])
  assert.equal(wire.stepCandidates.length,1)
  assert.equal(wire.stepCandidates[0].resource,'s1')
  const answer=proposal(inline([{resource:'s1'}]))
  const generated=await send(answer)
  assert.equal(generated.generatedSteps,undefined)
  assert.equal(generated.generatedWorkflows[0].nodes[0].uuid,step.uuid)
  assert.deepEqual(generated.generatedWorkflows[0].input_schema.required,['private_input'])
  const sent=JSON.stringify(state.calls[0])
  for(const secret of [step.name,step.description,step.uuid,step.version,'private_','/Users/test','only-for-testing'])assert(!sent.includes(secret))
  assert.deepEqual(preview.stepCatalog,[step])
  items[0]={...step,uuid:randomUUID()}
  await assert.rejects(send(answer),/发生变化/)
  assert.equal(state.calls.length,1)
})

test('助手混用已有流程与新流程，上层汇合和下层串行分别编号',async t=>{
  const flow=local('workflow'),step=local('step')
  const {send,wire}=await setup(t,[step,flow])
  assert.equal(wire.candidates[0].resource,'r1')
  assert.equal(wire.stepCandidates[0].resource,'s1')
  const merge={...examples.step,input_schema:schema('a','b'),code:'def execute(inputs, context):\n    return {"result":inputs["a"]+inputs["b"]}'}
  const answer=proposal(
    {resource:'r1',depends_on:[]},
    inline([{resource:'s1'},{step:examples.step,bindings:{i1:mapping()}}]),
    {...inline([{step:merge}]),depends_on:[1,2],bindings:{i1:mapping(1),i2:mapping(2)}}
  )
  const {value,generatedWorkflows,generatedSteps}=await send(answer)
  assert.equal(generatedWorkflows.length,2)
  assert.equal(generatedSteps.length,2)
  assert.equal(value.nodes[0].uuid,flow.uuid)
  assert.deepEqual(generatedWorkflows[0].nodes[1].bindings.text,{source:'node',node:'n1',path:'/private_output'})
  assert.deepEqual(value.nodes[2].bindings,{
    a:{source:'node',node:'n1',path:'/private_output'},
    b:{source:'node',node:'n2',path:'/result'}
  })
})

test('助手支持给内联或复用的流程添加循环，单次下游保持原绑定，不允许给步骤设置循环',async t=>{
  const flow=local('workflow')
  const {send,state,validate}=await setup(t,[flow])
  const plan=proposal({...inline(),loop:{}},{resource:'r1',depends_on:[1],bindings:{i1:mapping()}})
  const result=await send(plan)
  assert.deepEqual(result.value.nodes[0].loop,{count:0,interval_seconds:10})
  assert.deepEqual(state.checked[0].spec.nodes[0].loop,result.value.nodes[0].loop)
  assert(!Object.hasOwn(result.value.nodes[1],'loop'))
  assert.deepEqual(result.value.nodes[1].bindings.private_input,{source:'node',node:'n1',path:'/result'})
  const reused=loop=>send(proposal({resource:'r1',loop}))
  assert.deepEqual((await reused({count:3})).value.nodes[0].loop,{count:3,interval_seconds:10})
  assert.deepEqual((await reused({interval_seconds:30})).value.nodes[0].loop,{count:0,interval_seconds:30})
  for(const invalid of [true,null,[],{count:null},{count:-1},{count:1.5},{interval_seconds:0},{interval_seconds:86401},{extra:true}])
    await assert.rejects(reused(invalid))
  await assert.rejects(send(proposal(inline([{step:examples.step,loop:{}}]))),/未声明/)
  const graph=compileGraph('assistant',result.value.nodes,[...result.generatedWorkflows,flow])
  const compiled={...result,value:{...result.value,...graph}}
  const invalid=structuredClone(compiled)
  invalid.value.nodes[0].loop.count=10001
  await assert.rejects(validate(invalid),/次数/)
  compiled.generatedWorkflows[0].nodes[0].loop={count:2,interval_seconds:5}
  await assert.rejects(validate(compiled),/未声明.*loop/)
  assert.equal(state.checked.length,1)
})

test('助手可将新流程和已有流程编成一组，生成和二次校验均检查分组约束',async t=>{
  const flow=local('workflow')
  const {send,state,validate}=await setup(t,[flow])
  const after=node=>({resource:'r1',depends_on:[node],bindings:{i1:mapping(node)}})
  const loop={group:'daily_1-A'}
  const result=await send(proposal({...inline(),loop},{...after(1),loop},after(2)))
  const expected={...loop,count:0,interval_seconds:10}
  assert.deepEqual(result.value.nodes.map(n=>n.loop),[expected,expected,undefined])
  assert.deepEqual(state.checked[0].spec.nodes.map(n=>n.loop),[expected,expected,undefined])
  assert.deepEqual(result.value.nodes[2].bindings.private_input,{source:'node',node:'n2',path:'/private_output'})
  const value={...compileGraph('assistant',result.value.nodes,[...result.generatedWorkflows,flow,flow]),...meta}
  value.nodes[1].loop.count=2
  await assert.rejects(validate({...result,value}),/循环组/)
  const pair=(left,right=left)=>send(proposal({resource:'r1',loop:left},{...after(1),loop:right}))
  for(const group of [null,1,'','1a','-a','a.b','a'.repeat(33)])await assert.rejects(pair({group}),/循环组/)
  for(const patch of [{count:1},{interval_seconds:1},{group:'g2'}])await assert.rejects(pair(loop,{...loop,...patch}),/循环组/)
  await assert.rejects(send(proposal({resource:'r1',loop},after(1),{...after(2),loop})),/相互依赖/)
  assert.equal(state.checked.length,1)
})

test('禁止跨层候选、嵌套助手、双重来源、虚构版本、错误映射和环路',async t=>{
  const {send,state}=await setup(t,[local('step'),local('workflow')])
  for(const malformed of [
    {resource:'s1'},inline([{resource:'r1'}]),inline([{resource:'s2'}]),inline([inline()]),
    {...inline(),resource:'r1'},inline([{step:examples.step,resource:'s1'}]),
    {workflow:{...inline().workflow,uuid:randomUUID()}},inline([{step:{...examples.step,confirm_required:false}}]),
    {...inline(),depends_on:[1]},inline([{step:examples.step},{resource:'s1',depends_on:[]}]),
    inline([{step:examples.step},{resource:'s1',bindings:{i1:{node:1,field:'o99'}}}])
  ])await assert.rejects(send(proposal(malformed)))
  assert.equal(state.checked.length,0)
})

test('空库不反复追问，授权后只重试一次，校验失败不会发送本机信息',async t=>{
  const {state,send,preview}=await setup(t)
  const question={question:'先创建流程还是先创建步骤？'}
  await assert.rejects(send(question,{consent:false}),/确认/)
  assert.equal(state.calls.length,0)
  const result=await send([question,proposal(inline())],{allowRetry:true})
  assert.equal(result.retried,true)
  assert.equal(state.calls.length,2)
  const retry=structuredClone(preview.body)
  retry.messages[0].content+='\n'+preview.retryInstruction
  assert.deepEqual(state.calls[1],retry)
  await assert.rejects(send([question,question],{allowRetry:true}),/停止追问/)
  assert.equal(state.calls.length,4)
  state.valid=false
  await assert.rejects(send([proposal(inline()),proposal(inline())],{allowRetry:true}),/本地定义校验失败/)
  assert.deepEqual(state.calls[5],retry)
  assert.equal(state.calls.length,6)
})

test('嵌套步骤仅收窄额外声明的 linux，保留原平台子集，拒绝 linux-only 与未知平台',async t=>{
  const {state,preview,send}=await setup(t)
  const answer=platforms=>proposal(inline([{step:{...examples.step,platforms}}]))
  const instruction=preview.body.messages[0].content
  assert.match(instruction,/platforms 仅允许/)
  assert.match(instruction,/禁止联合类型/)
  for(const platforms of [['windows','macos'],['windows'],['macos']]){
    const {generatedSteps}=await send(answer([...platforms,'linux']))
    assert.deepEqual(generatedSteps[0].platforms,platforms)
    assert.deepEqual(state.checked.at(-1).generatedSteps[0].platforms,platforms)
  }
  for(const platforms of [['linux'],[],['windows','android'],['linux','android','macos'],null,'macos'])
    await assert.rejects(send(answer(platforms)),/支持系统/)
  assert.equal(state.checked.length,3)
})

test('工作流内联步骤同样保留明确的 Windows 或 macOS 平台，不把 Linux 单平台改成通用平台',async t=>{
  const platforms=['windows','macos','linux']
  t.mock.method(globalThis,'fetch',async()=>{
    const content=JSON.stringify(proposal({step:{...examples.step,platforms}}))
    return Response.json({choices:[{message:{content}}]})
  })
  const read=async req=>{
    if(req.action==='llmCandidates')return []
    assert.equal(req.action,'validate')
    assert.deepEqual(req.spec.platforms,['windows','macos'])
    return {valid:true}
  }
  const run=(action,options)=>compose({action,kind:'workflow',turns:['整理工作簿'],...options},read,()=>true,{WF_LLM_BASE_URL:'http://127.0.0.1:1'})
  const {digest}=await run('llmPreview')
  const generate=()=>run('llmGenerate',{digest,consent:true})
  const {generatedSteps}=await generate()
  assert.deepEqual(generatedSteps[0].platforms,['windows','macos'])
  platforms.splice(0,2)
  await assert.rejects(generate(),/支持系统/)
})

test('复用数组输出时只披露匿名结构，新步骤读取代号，原版本和模型源码不变',async t=>{
  const source=local('step')
  const detail={type:'object',properties:{
    private_count:{type:'integer',description:'标题数量',default:781945},
    private_name:{type:'string',description:'不可外发',examples:['private value']}
  },required:['private_count','private_name'],additionalProperties:false}
  source.output_schema={type:'object',properties:{private_rows:{type:'array',description:'标题列表',items:detail}},required:['private_rows']}
  const initial=structuredClone(source)
  const {send,state,wire,preview}=await setup(t,[source])
  const system=preview.body.messages[0].content
  assert.match(system,/模块顶层/)
  assert.match(system,/wf_key_/)
  const shape=wire.stepCandidates[0].outputs[0].shape
  assert.deepEqual(shape.items.required,['wf_key_1','wf_key_2'])
  assert.equal(shape.items.properties.wf_key_1.type,'integer')
  assert.ok(shape.items.properties.wf_key_1.matches.includes('标题'))
  for(const word of ['private_', '不可外发','781945','private value','x-wf-alias'])
    assert(!JSON.stringify(preview.body).includes(word))
  assert(!Object.hasOwn(preview,'aliases'))
  const code="def execute(inputs, context):\n    return {'result': str(sum(r['wf_key_1'] for r in inputs['rows']))}"
  const rows=structuredClone(shape)
  rows.description='数据行'
  for(const field of Object.values(rows.items.properties)){
    delete field.matches
    field.description='匿名字段'
  }
  const input_schema={type:'object',properties:{rows},required:['rows'],additionalProperties:false}
  const answer=()=>proposal(inline([{resource:'s1'},{step:{...examples.step,input_schema,code},bindings:{i1:mapping()}}]))
  const result=await send(answer(),{allowRetry:false})
  const [step]=result.generatedSteps
  assert.equal(state.calls.length,1)
  assert.equal(step.code,code)
  assert.deepEqual(source,initial)
  const restored=step.input_schema.properties.rows.items
  assert.deepEqual(restored.required,detail.required)
  assert.equal(restored.properties.private_count['x-wf-alias'],'wf_key_1')
  assert.equal(restored.properties.private_name['x-wf-alias'],'wf_key_2')
  assert.equal(result.generatedWorkflows[0].nodes[1].bindings.rows.path,'/private_rows')
  rows.items.properties.wf_key_1.type='string'
  await assert.rejects(send(answer()),/第 1 个流程.*n2.rows.*private_count.*integer.*string/)
  rows.items.properties.wf_key_9={type:'string',description:'未知代号'}
  await assert.rejects(send(answer()),/字段代号/)
  delete rows.items.properties.wf_key_9
  rows.items.properties.wf_key_1['x-wf-alias']='wf_key_2'
  await assert.rejects(send(answer()),/只能由本机解析/)
  assert.equal(state.checked.length,1)
})

test('敏感或未知形状的端口不会发送不完整的对象定义',async t=>{
  const source=local('step')
  const secret={type:'string',description:'标题','x-sensitive':true}
  const records={type:'array',description:'标题',items:{type:'object',properties:{private_name:secret}}}
  source.output_schema.properties={records,untyped:{type:'array',description:'标题'}}
  const {wire}=await setup(t,[source])
  assert(wire.stepCandidates[0].outputs.every(p=>!Object.hasOwn(p,'shape')))
})

test('密码、凭据控件及附加属性里的敏感字段隐藏整个端口结构',async t=>{
  const source=local('step')
  const field=widget=>({type:'string',description:'标题','x-ui':{widget}})
  const record=value=>({type:'object',description:'记录',properties:{detail:value}})
  const plain=record(field('text'))
  const ports={
    password:record(field('password')),
    credential:{type:'array',description:'列表',items:record(field('credential'))},
    extras:{...plain,additionalProperties:{type:'array',items:record({'x-sensitive':true,type:'string'})}},
    plain
  }
  source.input_schema={type:'object',properties:ports}
  source.output_schema={type:'object',properties:ports}
  const {wire}=await setup(t,[source])
  for(const group of ['inputs','outputs']){
    assert.deepEqual(wire.stepCandidates[0][group].map(p=>Object.hasOwn(p,'shape')),[false,false,false,true])
  }
})

test('重复的端口关键词不会压过准确命中的候选名称',async t=>{
  const broad={...local('step'),name:'生成报表',input_schema:schema('first','second','third','fourth')}
  const exact={...local('step'),name:'统一标题格式'}
  for(const p of Object.values(broad.input_schema.properties))p.description='统一标题格式'
  const {preview,wire}=await setup(t,[broad,exact])
  assert.equal(preview.stepCatalog[0].uuid,exact.uuid)
  assert.deepEqual(wire.stepCandidates[0].nameMatches,['统一','一标','标题','题格','格式'])
})

test('旧文件选择器的类型在规划和连线检查中保持一致，另存位置不能绑定上游',async t=>{
  const existing=local('step')
  existing.input_schema.properties.private_input['x-data-type']='save_file'
  existing.output_schema.properties.private_output['x-ui']={widget:'file'}
  const {send,wire}=await setup(t,[existing])
  assert.equal(wire.stepCandidates[0].inputs[0].format,'save-file')
  assert.equal(wire.stepCandidates[0].outputs[0].format,'file')
  const next=structuredClone(examples.step)
  const answer=proposal(inline([{resource:'s1'},{step:next,bindings:{i1:mapping()}}]))
  next.input_schema.properties.text.format='file'
  const result=await send(answer)
  assert.equal(result.generatedWorkflows[0].nodes[1].bindings.text.path,'/private_output')
  next.input_schema.properties.text.format='save_file'
  await assert.rejects(send(answer),/不兼容/)
})
