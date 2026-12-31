import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {compose} from '../llm.cjs'
import {examples} from '../prompts.cjs'
import {compileGraph} from '../src/graph.ts'

const env={WF_LLM_BASE_URL:'http://127.0.0.1:1/v1',WF_LLM_API_KEY:'fixture-key-998'}
const ref=({uuid,version})=>({uuid,version})
const metadata={name:'业务私有名称',description:'内部业务说明',scenarios:['私有场景']}
const schema=(...names)=>({
  type:'object',additionalProperties:false,required:names,
  properties:Object.fromEntries(names.map(k=>[k,{type:'string',description:'保密字段',default:'隐私默认值'}]))
})
const item=(kind='step')=>({
  ...metadata,uuid:randomUUID(),version:'3.4.56',kind,
  input_schema:schema('private_input'),output_schema:schema('private_output')
})
const step=()=>({...item(),code:'def execute(inputs, context):\n    return {"private_output":inputs["private_input"].upper()}'})
const wire=p=>JSON.parse(p.body.messages[1].content)
function setup(t,original=step(),catalog=[]){
  const calls=[],checked=[]
  const state={base:ref(original),origin:'local',status:'ready',current:true,answer:examples.step,original}
  t.mock.method(globalThis,'fetch',async (_,opts)=>{
    calls.push(JSON.parse(opts.body))
    return Response.json({choices:[{message:{content:JSON.stringify(state.answer)}}]})
  })
  const read=async req=>{
    switch(req.action){
      case 'list':return [{...state.base,kind:original.kind,origin:state.origin,status:state.status}]
      case 'get':
        assert.deepEqual(req,{action:'get',...state.base})
        return state.original
      case 'llmCandidates':return catalog
      case 'validate':checked.push(req.spec);return {valid:true}
      default:assert.fail('不得保存或执行 '+req.action)
    }
  }
  const run=(action,opts={})=>compose({action,kind:original.kind,base:state.base,turns:['优化处理'],...opts},read,()=>state.current,env)
  return {state,calls,checked,preview:opts=>run('llmPreview',opts),
    send:(p,opts)=>run('llmGenerate',{digest:p.digest,consent:true,...opts}),
    validate:(p,value)=>run('llmValidate',{digest:p.digest,value})}
}

test('步骤修订默认只发送匿名类型，显式选择源码后只使用本机原版',async t=>{
  const {state,calls,preview,send}=setup(t)
  const p=await preview()
  const port={type:'string',required:true}
  assert.deepEqual(wire(p).original,{inputs:[port],outputs:[port]})
  assert.equal(p.original,undefined)
  await send(p,{body:{code:'伪造源码'},original:{code:'伪造源码'}})
  assert.deepEqual(calls[0],p.body)
  for(const value of [...Object.values(state.base),env.WF_LLM_API_KEY,'private_input','private_output','隐私默认值','业务私有名称','保密字段','伪造源码'])
    assert(!JSON.stringify(calls[0]).includes(value))
  state.origin='generated'
  const opted={includeSource:true,base:{...state.base,code:'伪造源码'}}
  const withCode=await preview(opted)
  assert.notEqual(withCode.digest,p.digest)
  assert.equal(wire(withCode).original.code,state.original.code)
  await send(withCode,opted)
  assert.deepEqual(calls[1],withCode.body)
})

test('修订只能读可用的本地同类版本，不能借用授权或过期摘要',async t=>{
  const {state,calls,preview,send,validate}=setup(t)
  const p=await preview()
  await assert.rejects(preview({includeSource:true,base:undefined}),/只有修订/)
  await assert.rejects(preview({kind:'assistant',includeSource:true}),/重新选择/)
  await assert.rejects(preview({kind:'workflow'}),/同类资源/)
  await assert.rejects(send(p,{includeSource:true}),/变化/)
  await assert.rejects(send(p,{consent:false}),/确认/)
  await assert.rejects(send(p,{base:{...state.base,version:'3.4.57'}}),/同类资源/)
  state.current=false
  await assert.rejects(send(p),/会话/)
  state.current=true
  state.origin='imported'
  await assert.rejects(preview({includeSource:true}),/同类资源/)
  await assert.rejects(send(p),/同类资源/)
  state.origin='local'
  state.status='disabled'
  await assert.rejects(send(p),/同类资源/)
  state.status='ready'
  state.original.code+='\n# 同接口，原版内容变化'
  await assert.rejects(send(p),/变化/)
  await assert.rejects(validate(p,examples.step),/变化/)
  state.original.uuid=randomUUID()
  await assert.rejects(preview(),/不匹配/)
  assert.equal(calls.length,0)
})

test('源码含路径、凭据、链接、邮箱或 UUID 时拦截，仅传匿名接口仍可用',async t=>{
  const {state,calls,preview}=setup(t)
  for(const sample of ['C:\\private\\data','/Users/test/a','password="dummy"','https://example.invalid',
    'a@example.invalid',randomUUID(),env.WF_LLM_API_KEY,'Bearer dummy','sk-fixture123456']){
    state.original.code=step().code+'\n# '+sample
    await assert.rejects(preview({includeSource:true}),/隐私信息/)
    assert.equal(wire(await preview()).original.code,undefined)
  }
  assert.equal(calls.length,0)
})

for(const kind of ['workflow','assistant']){
  test(kind+' 修订优先锁定旧版，匿名传递拓扑，恢复坐标、确认、映射及本地常量',async t=>{
    const child=kind==='workflow'?'step':'workflow'
    const first=item(child),second={...item(child),input_schema:schema('private_input','private_fixed')}
    const candidates=[...Array.from({length:23},()=>({...item(child),name:'优化处理'})),second,first]
    const original={...item(kind),nodes:[
      {id:'old_a',...ref(first),x:150,y:90,confirm_required:true,depends_on:[],
        bindings:{private_input:{source:'input',path:'/internal_alias'}}},
      {id:'old_b',...ref(second),x:500,y:90,confirm_required:false,depends_on:['old_a'],
        ...(kind==='assistant'?{loop:{count:0,interval_seconds:10},
          end_round:{op:'eq',path:'/private_output',value:'私有终止值'},
          exit_loop:{op:'eq',path:'/private_output',value:'私有退出值'},
          conditions:{old_a:{op:'regex',path:'/private_output',value:'^私有分支值\\d+$'}}}:{}),
        bindings:{private_input:{source:'node',node:'old_a',path:'/private_output'},
          private_fixed:{source:'constant',value:'禁止外发常量'}}}
    ]}
    const snapshot=structuredClone(original)
    const {state,preview,send,validate,calls,checked}=setup(t,original,candidates)
    const p=await preview()
    assert.equal(p.catalog.length,20)
    assert.deepEqual(p.catalog.slice(0,2),[first,second])
    const {nodes}=wire(p).original
    assert.deepEqual(nodes,[
      {resource:'r1',depends_on:[],bindings:{}},
      {resource:'r2',depends_on:[1],bindings:{i1:{node:1,field:'o1'}},
        ...(kind==='assistant'?{loop:{count:0,interval_seconds:10}}:{})}
    ])
    state.answer={...metadata,nodes}
    const {value}=await send(p)
    assert.deepEqual(value.nodes,original.nodes)
    assert.doesNotMatch(JSON.stringify(calls),/old_a|private_input|private_fixed|internal_alias|禁止外发常量|隐私默认值|私有分支值|私有终止值|私有退出值/)
    const full={...value,...compileGraph(kind,value.nodes,[first,second])}
    await validate(p,full)
    assert.deepEqual(checked[0].nodes,original.nodes)
    if(kind==='assistant'){
      const unguarded=structuredClone(full)
      delete unguarded.nodes[1].exit_loop
      await assert.rejects(validate(p,unguarded),/分支条件/)
      unguarded.nodes.pop()
      await assert.rejects(validate(p,unguarded),/退出循环条件/)
      const changed=structuredClone(full)
      changed.nodes[1].conditions.old_a.value='替换'
      await assert.rejects(validate(p,changed),/分支条件/)
      delete changed.nodes[1].conditions
      await assert.rejects(validate(p,changed),/分支条件/)
    }
    for(const change of [
      n=>{n.bindings.private_fixed.value='篡改'},
      n=>{n.id='冒用节点'},
      n=>{n.uuid=first.uuid},
      n=>{n.bindings.private_input={source:'constant',value:'禁止外发常量'}}
    ]){
      const altered=structuredClone(full)
      change(altered.nodes[1])
      await assert.rejects(validate(p,altered),/固定业务值/)
    }
    assert.equal(checked.length,1)
    assert.deepEqual(original,snapshot)
    candidates.pop()
    await assert.rejects(preview(),/原版引用/)
    assert.equal(calls.length,1)
  })
}

test('修订旧版助手时将有限循环转为持续循环，保留原间隔，支持局部修改和明确取消',async t=>{
  const flow=item('workflow')
  const original={...item('assistant'),nodes:[{id:'private_id',...ref(flow),depends_on:[],bindings:{},
    loop:{count:5,interval_seconds:42}}]}
  const {preview,send,state}=setup(t,original,[flow])
  const p=await preview()
  assert.deepEqual(wire(p).original.nodes[0].loop,{count:0,interval_seconds:42})
  assert.doesNotMatch(p.body.messages[1].content,/private_id/)
  const revise=async patch=>{
    state.answer={...metadata,nodes:[{resource:'r1',...patch}]}
    return (await send(p)).value.nodes[0]
  }
  assert.deepEqual((await revise({})).loop,{count:0,interval_seconds:42})
  assert.deepEqual((await revise({loop:{}})).loop,{count:0,interval_seconds:42})
  assert.deepEqual((await revise({loop:{count:0}})).loop,{count:0,interval_seconds:42})
  assert.deepEqual((await revise({loop:{interval_seconds:11}})).loop,{count:0,interval_seconds:11})
  assert(!Object.hasOwn(await revise({loop:null}),'loop'))
  await assert.rejects(revise({loop:{interval_seconds:null}}),/间隔/)
  assert.deepEqual(original.nodes[0].loop,{count:5,interval_seconds:42})
})

test('助手修订匿名传递循环组，同步局部修改，删除成员后保留剩余流程的循环',async t=>{
  const flows=[item('workflow'),item('workflow'),item('workflow')]
  const schedule={count:0,interval_seconds:60}
  const loop={group:'private_batch',...schedule}
  const original={...item('assistant'),nodes:flows.map((v,i)=>({
    ...ref(v),id:'private_node_'+i,depends_on:[],bindings:{},...(i<2?{loop}:{})
  }))}
  const snapshot=structuredClone(original)
  const {preview,send,state}=setup(t,original,flows)
  const p=await preview()
  assert.doesNotMatch(p.body.messages[1].content,/private_batch|private_node/)
  const alias={group:'g1',...schedule}
  assert.deepEqual(wire(p).original.nodes.map(n=>n.loop),[alias,alias,undefined])
  const revise=async(...loops)=>{
    state.answer={...metadata,nodes:loops.map((loop,i)=>({resource:'r'+(i+1),depends_on:[],loop}))}
    return (await send(p)).value.nodes.map(n=>n.loop)
  }
  assert.deepEqual(await revise(alias,alias,undefined),[loop,loop,undefined])
  assert.deepEqual(await revise(undefined,undefined),[loop,loop])
  const updated={...loop,count:0,interval_seconds:75}
  assert.deepEqual(await revise({count:0},{interval_seconds:75},{group:'g1'}),[updated,updated,updated])
  assert.deepEqual(await revise(undefined),[schedule])
  assert.deepEqual(await revise(null,alias),[undefined,schedule])
  assert.deepEqual(await revise(null,null),[undefined,undefined])
  await assert.rejects(revise({count:2},{count:4}),/循环组/)
  await assert.rejects(revise({group:'g3'},undefined),/循环组/)
  assert.deepEqual(original,snapshot)
})

test('修订新建循环组时避免与隐藏的原组重名，缺省为间隔 10 秒的持续循环',async t=>{
  const flow=item('workflow')
  const loop={group:'g2',count:0,interval_seconds:12}
  const original={...item('assistant'),nodes:['left','right'].map(id=>({id,...ref(flow),depends_on:[],bindings:{},loop}))}
  const {preview,send,state}=setup(t,original,[flow])
  const p=await preview()
  assert.deepEqual(wire(p).original.nodes.map(n=>n.loop.group),['g1','g1'])
  const node={resource:'r1',depends_on:[]},extra={...node,loop:{group:'g2'}}
  state.answer={...metadata,nodes:[node,node,extra,extra]}
  const [a,b,c,d]=(await send(p)).value.nodes.map(n=>n.loop)
  assert.deepEqual([a,b],[loop,loop])
  assert.deepEqual(c,d)
  assert.ok(c.group&&c.group!==loop.group)
  assert.deepEqual(c,{group:c.group,count:0,interval_seconds:10})
})

test('助手保留并行分支和汇合顺序，重复引用同一流程按位置还原',async t=>{
  const branch=item('workflow'),join={...item('workflow'),input_schema:schema('left','right')}
  const nodes=['left_branch','right_branch'].map((id,i)=>({
    id,...ref(branch),depends_on:[],confirm_required:i===1,x:130,y:70+140*i,
    bindings:{private_input:{source:'input',path:'/branch_'+i}}
  }))
  nodes.push({id:'join',...ref(join),depends_on:nodes.map(n=>n.id),x:450,y:50,confirm_required:true,
    bindings:{left:{source:'node',node:'left_branch',path:'/private_output'},right:{source:'node',node:'right_branch',path:'/private_output'}}})
  const {preview,send,state}=setup(t,{...item('assistant'),nodes},[join,branch])
  const p=await preview()
  assert.deepEqual(wire(p).original.nodes.map(n=>n.resource),['r1','r1','r2'])
  assert.deepEqual(wire(p).original.nodes[2].depends_on,[1,2])
  state.answer={...metadata,nodes:wire(p).original.nodes}
  assert.deepEqual((await send(p)).value.nodes,nodes)
})

test('模型不能指定原节点身份、关闭确认或插入常量，原版隐藏参数变化也须重新预览',async t=>{
  const part=item()
  const node={id:'original',...ref(part),depends_on:[],confirm_required:true,
    bindings:{private_input:{source:'constant',value:'local-only-value'}}}
  const {state,calls,send,preview}=setup(t,{...item('workflow'),nodes:[node]},[part])
  const p=await preview()
  for(const patch of [{uuid:part.uuid},{confirm_required:false},{bindings:{i1:{source:'constant',value:'added'}}}]){
    state.answer={...metadata,nodes:[{resource:'r1',...patch}]}
    await assert.rejects(send(p),/未声明/)
  }
  node.bindings.private_input.value='changed-locally'
  const fresh=await preview()
  assert.deepEqual(fresh.body,p.body)
  assert.notEqual(fresh.digest,p.digest)
  await assert.rejects(send(p),/变化/)
  assert.equal(calls.length,3)
})

test('串行流程保留跨节点的旧绑定，移除上游时不会引用已删除的节点',async t=>{
  const parts=[item(),item(),item()]
  const nodes=parts.map((v,i)=>({
    id:'task'+i,...ref(v),depends_on:i?['task'+(i-1)]:[],bindings:{
      private_input:i?{source:'node',node:'task0',path:'/private_output'}:{source:'input',path:'/title'}
    }
  }))
  const {state,preview,send}=setup(t,{...item('workflow'),nodes},parts)
  const p=await preview()
  state.answer={...metadata,nodes:wire(p).original.nodes}
  assert.deepEqual((await send(p)).value.nodes[2].bindings,nodes[2].bindings)
  state.answer={...metadata,nodes:[{resource:'r2'},{resource:'r3'}]}
  assert.deepEqual((await send(p)).value.nodes[1].bindings,{})
})
