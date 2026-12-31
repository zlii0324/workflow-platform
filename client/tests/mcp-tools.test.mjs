import test from 'node:test'
import assert from 'node:assert/strict'
import {createTools,tools} from '../mcp-tools.cjs'
import {examples} from '../prompts.cjs'
import {createWorkspace} from '../workspace.cjs'

const first={depends_on:[],bindings:{}}
const second={depends_on:[1],bindings:{text:{node:1,field:'result'}}}
const step=examples.step
const flow={...examples.workflow,nodes:[{step,...first}]}
const assistant={...examples.assistant,nodes:[{workflow:flow,...first}]}
function setup(){
  const state={rows:[],reviews:[],writes:[],runs:[],calls:[],approvals:[],refreshes:0}
  const call=createTools({
    refresh:()=>state.refreshes++,
    async review(info,signal){
      state.reviews.push(info)
      if(state.onReview)await state.onReview(info,signal)
      return state.approvals.shift()??true
    },
    async access(req){
      state.calls.push(req.action)
      const ok=data=>({ok:true,data})
      if(req.action==='list')return ok(state.rows)
      if(req.action==='get')return ok(state.rows.find(r=>r.uuid===req.uuid&&r.version===req.version))
      if(req.action==='inspect')return ok({items:state.rows})
      if(req.action==='session')return ok({})
      if(req.action==='run'){state.runs.push(req);return ok(state.outputs??{result:'approved-output'})}
      if(req.action==='llmCandidates')return ok(state.rows.filter(r=>r.origin!=='imported'&&r.kind!=='assistant'))
      if(req.action==='validate')return state.invalid?{ok:false,error:'校验未通过'}:ok({valid:true})
      if(req.action==='save'){
        state.writes.push(req)
        for(const spec of [...req.generatedSteps??[],...req.generatedWorkflows??[],req.spec])
          state.rows.push({...spec,status:'ready',origin:'generated',owner:'private-owner'})
        return ok({})
      }
      assert.fail(req.action)
    }
  })
  return {state,send:(name,args={},signal=new AbortController().signal)=>call(name,args,signal)}
}

test('工具只暴露检索、描述、创建和运行助手，顺序创建复用锁定的版本',async()=>{
  const {state,send}=setup()
  assert.deepEqual(tools.map(t=>t.name),['list_resources','describe_resource','run_assistant','create_step','create_workflow','create_assistant'])
  const a=await send('create_step',step)
  const b=await send('create_workflow',{...flow,nodes:[{...first,resource:a.ref},{...second,step:{...step,name:'再清理一次'}}]})
  const c=await send('create_assistant',{...assistant,nodes:[{...first,resource:b.ref}]})
  assert.equal(state.refreshes,3)
  assert.equal(state.rows.length,4)
  const [saved,linked,,root]=state.rows
  assert.ok(saved.confirm_required&&!saved.idempotent&&saved.max_retries===0)
  assert.equal(root.nodes[0].uuid,state.rows[2].uuid)
  assert.equal(state.rows[2].nodes[0].uuid,saved.uuid)
  assert.equal(state.rows[2].nodes[1].uuid,linked.uuid)
  assert.deepEqual(state.rows[2].nodes[1].bindings.text,{source:'node',node:'n1',path:'/result'})
  assert.equal(c.created.length,0)
  assert(state.writes.every(w=>w.generated))
  assert.equal(state.runs.length,0)
  assert.equal((await send('list_resources',{kind:'assistant'})).items[0].ref,c.ref)
  assert.equal((await send('list_resources',{limit:1,offset:1})).items.length,1)
  const detail=await send('describe_resource',{resource:c.ref})
  assert.deepEqual(detail.input_schema.required,['text'])
  assert.equal(detail.can_run,true)
  assert.doesNotMatch(JSON.stringify(detail),/private-owner|def execute/)
  const result=await send('run_assistant',{resource:root.name,inputs:{text:'input'},request_id:'r1'})
  assert.deepEqual(result.outputs,{result:'approved-output'})
  assert.deepEqual(state.reviews.map(v=>v.action),['save','save','save','run','output'])
  assert.match(state.reviews[0].content,/def execute/)
  assert.match(state.reviews.at(-1).content,/approved-output/)
  await assert.rejects(send('run_assistant',{resource:c.ref,inputs:{},request_id:'r1'}),{code:'ALREADY_PROCESSED'})
  assert.equal(state.runs.length,1)
})

test('MCP 资源摘要和搜索隐藏未分类占位值，保留用户自定义分类',async()=>{
  const {send}=setup()
  const child={...flow,category:'general',nodes:[{...first,step:{...step,category:'general'}}]}
  const saved=await send('create_assistant',{...assistant,category:'general',nodes:[{...first,workflow:child}]})
  assert.deepEqual(saved.created.map(item=>item.category),['',''])
  assert.deepEqual((await send('list_resources')).items.map(item=>item.category),['','',''])
  assert.equal((await send('describe_resource',{resource:saved.ref})).category,'')
  assert.equal((await send('run_assistant',{resource:saved.ref,inputs:{text:'x'}})).category,'')
  assert.equal((await send('list_resources',{query:'general'})).total,0)
  await send('create_step',{...step,category:'GENERAL'})
  assert.deepEqual((await send('list_resources',{query:'general'})).items.map(item=>item.category),['GENERAL'])
})

test('MCP 按 UUID 防止重复创建，桌面删除后允许使用新的请求号重建',async()=>{
  const {state,send}=setup()
  const create=request_id=>send('create_step',{...step,request_id})
  const saved=await create('original')
  state.rows[0].version='1.0.1'
  await assert.rejects(create('after-upgrade'),{code:'ALREADY_PROCESSED'})
  state.rows=[]
  await assert.rejects(create('original'),{code:'ALREADY_PROCESSED'})
  const fresh=await create('after-deletion')
  assert.notEqual(fresh.ref,saved.ref)
  await assert.rejects(create('another'),{code:'ALREADY_PROCESSED'})
  assert.equal(state.reviews.length,2)
  assert.equal(state.writes.length,2)
})

test('单次创建整套助手，先校验，拒绝、校验失败和仅验证均不落库',async()=>{
  const {state,send}=setup()
  const result=await send('create_assistant',{...assistant,validate_only:true})
  assert.ok(result.valid&&!result.saved)
  assert.equal(state.reviews.length,0)
  state.invalid=true
  await assert.rejects(send('create_assistant',assistant),{code:'VALIDATION_ERROR'})
  state.invalid=false
  state.approvals.push(false)
  await assert.rejects(send('create_assistant',assistant),{code:'DECLINED'})
  assert.equal(state.writes.length,0)
  const saved=await send('create_assistant',assistant)
  assert.deepEqual(saved.created.map(s=>s.kind),['step','workflow'])
  assert.equal(state.writes.length,1)
  assert.equal(state.rows.length,3)
  await assert.rejects(send('create_assistant',assistant),{code:'ALREADY_PROCESSED'})
  assert.equal(state.writes.length,1)
})

test('不能伪造授权、版本、脚本执行入口、跨层绑定或运行步骤',async()=>{
  const {state,send}=setup()
  for(const [name,args] of [
    ['upload',{}],['create_step',{...step,confirm_required:false}],
    ['create_assistant',{...assistant,version:'2.0.0'}],
    ['create_assistant',{...assistant,nodes:[{...first,step}]}],
    ['create_workflow',{...flow,nodes:[{step,...first},{...second,step,bindings:{text:{node:1,field:'missing'}}}]}],
    ['create_step',{...step,capabilities:['not_allowed']}],
    ['create_step',{...step,dependencies:undefined}],
    ['run_assistant',{resource:'x',inputs:{},confirmed:true,draft:assistant}]
  ])await assert.rejects(send(name,args))
  assert.equal(state.reviews.length,0)
  await send('create_step',step)
  await assert.rejects(send('run_assistant',{resource:step.name,inputs:{}}),{code:'NOT_FOUND'})
  state.rows[0].origin='imported'
  await assert.rejects(send('create_workflow',{...flow,nodes:[{resource:step.name,...first}]}),{code:'NOT_FOUND'})
  assert.equal(state.runs.length,0)
})

test('同名歧义、敏感参数与拒绝回传都不能向模型泄露结果',async()=>{
  const {state,send}=setup()
  const saved=await send('create_assistant',assistant)
  const root=state.rows.at(-1)
  state.rows.push({...root,version:'1.0.1'})
  await assert.rejects(send('run_assistant',{resource:root.name,inputs:{}}),{code:'AMBIGUOUS'})
  const req={resource:saved.ref,inputs:{text:'not_returned'}}
  state.approvals.push(false,true,false)
  await assert.rejects(send('run_assistant',req),{code:'DECLINED'})
  assert.equal(state.runs.length,0)
  await assert.rejects(send('run_assistant',req),e=>e.code==='DECLINED'&&!e.message.includes('approved-output'))
  assert.equal(state.runs.length,1)
  root.input_schema={type:'object',properties:{pin:{type:'string',default:'private-key',description:'private-description','x-ui':{widget:'password'}}}}
  const detail=await send('describe_resource',{resource:saved.ref})
  assert.equal(detail.can_run,false)
  assert.doesNotMatch(JSON.stringify(detail),/private-/)
  await assert.rejects(send('run_assistant',req),{code:'SENSITIVE_DATA'})
  assert.equal(state.runs.length,1)
})

test('审批期间排斥重复写入，取消后不保存',async()=>{
  const {state,send}=setup()
  const gate=Promise.withResolvers(),started=Promise.withResolvers(),controller=new AbortController()
  state.onReview=async()=>{started.resolve();await gate.promise}
  const task=send('create_step',step,controller.signal)
  await started.promise
  await assert.rejects(send('create_step',step),{code:'BUSY'})
  controller.abort()
  gate.resolve()
  await assert.rejects(task,/aborted/i)
  assert.equal(state.writes.length,0)
})

test('本机 MCP 随账号切换授权范围，离线或已退出时旧操作无法读取资源',async()=>{
  const user={uuid:'08e82bec-6167-4c85-9e4a-308ae30d0738',is_active:true}
  let offline=false,access
  const {request}=createWorkspace({
    url:'http://127.0.0.1:8012',home:'local',
    async fetchImpl(){
      if(offline)throw Error('offline')
      return Response.json({user,token:'private'})
    },
    mcp:{bind(next){access=next}},
    async send(req){assert.equal(req.action,'list');return {ok:true,data:[]}},
    confirmRun:async()=>false
  })
  const go=(action,extra={})=>request({action,...extra})
  const login=()=>go('login',{login:'sample',password:'test'})
  await login()
  const first=access,ask=(action='list')=>first({action},new AbortController().signal)
  assert.equal((await ask('upload')).ok,false)
  assert.equal((await ask()).ok,true)
  assert.equal((await go('validate',{external:true})).ok,false)
  assert.equal((await go('run',{external:true,approved:true})).ok,false)
  offline=true
  assert.equal((await ask()).code,'UNAVAILABLE')
  offline=false
  await go('logout')
  assert.equal(access,null)
  assert.equal((await ask()).ok,false)
  await login()
  assert.equal((await ask()).ok,false)
  assert.equal((await access({action:'list'},new AbortController().signal)).ok,true)
})

test('MCP 创建、仅校验和描述均展示实际循环参数，普通下游只绑定本轮输出',async()=>{
  const {state,send}=setup()
  const source=await send('create_workflow',flow)
  const args={...assistant,nodes:[{resource:source.ref,...first,loop:{}},{workflow:flow,...second}]}
  const expected=[{node:1,count:0,interval_seconds:10}]
  const check=await send('create_assistant',{...args,validate_only:true})
  assert.deepEqual(check.loops,expected)
  assert.equal(state.writes.length,1)
  const saved=await send('create_assistant',args)
  assert.deepEqual(saved.loops,expected)
  const detail=await send('describe_resource',{resource:saved.ref})
  assert.deepEqual(detail.loops,expected)
  assert.equal(detail.can_run,false)
  const {nodes}=state.writes.at(-1).spec
  assert.deepEqual(nodes[0].loop,{count:0,interval_seconds:10})
  assert(!Object.hasOwn(nodes[1],'loop'))
  assert.deepEqual(nodes[1].bindings.text,{source:'node',node:'n1',path:'/result'})
  assert.match(state.reviews.at(-1).detail,/持续循环.*10 秒.*无产出时自动跳过依赖该结果的下游流程/)
  assert.equal(state.runs.length,0)
  for(const loop of [null,true,{count:1},{count:10001},{count:1.5},{interval_seconds:0},{extra:true}])
    await assert.rejects(send('create_assistant',{...assistant,nodes:[{workflow:flow,...first,loop}]}))
  await assert.rejects(send('create_workflow',{...flow,nodes:[{step,...first,loop:{}}]}))
  assert.equal(state.writes.length,2)
})

test('MCP 校验和保存正则分支，审批展示完整表达式，工具返回的条件摘要不含比较值',async()=>{
  const {state,send}=setup()
  const source=await send('create_workflow',flow)
  const end_round={op:'regex',path:'/result',value:'^$'}
  const exit_loop={op:'regex',path:'/result',value:'^stop-checking$'}
  const rule={op:'regex',path:'/result',value:'(?i)ticket-\\d+$'}
  const args={...assistant,nodes:[
    {...first,resource:source.ref,loop:{},end_round,exit_loop},
    {...second,workflow:flow,conditions:{1:rule}}
  ]}
  const expected=[
    {node:1,action:'end_round',op:'regex',path:'/result'},
    {node:1,action:'exit_loop',op:'regex',path:'/result'},
    {node:2,from:1,action:'condition',op:'regex',path:'/result'}
  ]
  const preview=await send('create_assistant',{...args,validate_only:true})
  assert.equal(state.reviews.length,1)
  state.approvals.push(false)
  await assert.rejects(send('create_assistant',args),{code:'DECLINED'})
  assert.equal(state.writes.length,1)
  const saved=await send('create_assistant',args)
  const [poll,analyze]=state.writes.at(-1).spec.nodes
  assert.deepEqual(poll.end_round,end_round)
  assert.deepEqual(poll.exit_loop,exit_loop)
  assert.deepEqual(analyze.conditions,{n1:rule})
  assert.deepEqual(analyze.bindings.text,{source:'node',node:'n1',path:'/result'})
  for(const condition of [rule,end_round,exit_loop])
    assert(state.reviews.at(-1).content.includes(JSON.stringify(condition.value)))
  // Desktop-authored assistants can use arbitrary node IDs rather than n1, n2.
  poll.id='mail'
  analyze.depends_on=['mail']
  analyze.conditions={mail:rule}
  analyze.bindings.text.node='mail'
  const detail=await send('describe_resource',{resource:saved.ref})
  for(const result of [preview,saved,detail]){
    assert.deepEqual(result.branches,expected)
    assert.doesNotMatch(JSON.stringify(result),/stop-checking|ticket-/)
  }
  assert.equal(detail.can_run,false)
  assert.equal(state.runs.length,0)
})

test('MCP 多前驱按序号绑定条件，保留空字符串、数字 0 和布尔 false',async()=>{
  const {state,send}=setup()
  const {ref:resource}=await send('create_workflow',flow)
  Object.assign(state.rows.at(-1).output_schema.properties,{
    count:{type:'integer',description:'计数'},done:{type:'boolean',description:'完成'}
  })
  const a={op:'ne',path:'/result',value:''},b={op:'eq',path:'/count',value:0},c={op:'eq',path:'/done',value:false}
  const entry={...first,resource}
  await send('create_assistant',{...assistant,nodes:[
    entry,entry,entry,{...second,resource,depends_on:[1,2,3],conditions:{1:a,2:b,3:c}}
  ]})
  const last=state.writes.at(-1).spec.nodes.at(-1)
  assert.deepEqual(last.conditions,{n1:a,n2:b,n3:c})
})

test('MCP 敏感字段和文件仅可判空，条件摘要不返回判空路径',async()=>{
  const {state,send}=setup()
  const {ref:resource}=await send('create_workflow',flow)
  Object.assign(state.rows.at(-1).output_schema.properties,{
    private_note:{type:'string',description:'内部备注','x-sensitive':true},
    inbox:{type:'string',description:'邮件文件',format:'file'}
  })
  const check=rule=>send('create_assistant',{...assistant,validate_only:true,nodes:[
    {...first,resource},{...second,workflow:flow,conditions:{1:rule}}
  ]})
  for(const path of ['/private_note','/inbox']){
    await assert.rejects(check({op:'regex',path,value:'x'}))
    const preview=await check({op:'not_empty',path})
    assert.deepEqual(preview.branches,[{node:2,from:1,action:'condition',op:'not_empty'}])
    assert.doesNotMatch(JSON.stringify(preview),/private_note|inbox/)
  }
})

test('MCP 在审批前拒绝非法条件、非直接前驱、跨层条件及循环范围外的结束规则',async()=>{
  const {state,send}=setup()
  const poll={...first,workflow:flow},child={...second,workflow:flow}
  const create=(...nodes)=>send('create_assistant',{...assistant,nodes})
  const rule={op:'regex',path:'/result',value:'订单'}
  for(const condition of [
    {...rule,op:'unknown'},{op:'regex',value:'a'},{op:'regex',path:'/result'},
    {...rule,path:'/missing'},{...rule,value:0},{...rule,value:''},{...rule,value:'字'.repeat(1025)},
    {...rule,flags:'i'},{op:'empty',value:false},{op:'always',path:'/result'}
  ])await assert.rejects(create(poll,{...child,conditions:{1:condition}}))
  for(const key of ['0','2','01','n1','1.0'])await assert.rejects(create(poll,{...child,conditions:{[key]:rule}}))
  await assert.rejects(create(poll,child,{...child,depends_on:[2],bindings:{},conditions:{1:rule}}))
  await assert.rejects(create({...poll,loop:{},exit_loop:{op:'always'}}))
  for(const field of [{end_round:rule},{exit_loop:rule},{conditions:{1:rule}}]){
    await assert.rejects(create({...poll,...field}))
    await assert.rejects(send('create_workflow',{...flow,nodes:[{...first,step,...field}]}))
  }
  assert.equal(state.reviews.length,0)
  assert.equal(state.writes.length,0)
})

test('MCP 每个循环组只列出一次，独立循环仍用单个序号，审批展示所有组员',async()=>{
  const {state,send}=setup()
  const loop={group:'g1',count:0,interval_seconds:15}
  const args={...assistant,nodes:[
    {workflow:flow,...first,loop},{workflow:flow,...first,loop:{count:0}},{workflow:flow,...second,loop}
  ]}
  const expected=[{...loop,nodes:[1,3]},{node:2,count:0,interval_seconds:10}]
  const check=await send('create_assistant',{...args,validate_only:true})
  assert.deepEqual(check.loops,expected)
  assert.equal(state.writes.length,0)
  const saved=await send('create_assistant',args)
  assert.deepEqual(saved.loops,expected)
  const detail=await send('describe_resource',{resource:saved.ref})
  assert.deepEqual(detail.loops,expected)
  assert.equal(detail.can_run,false)
  const [review]=state.reviews
  assert.equal(review.detail.match(/循环组/g).length,1)
  assert.match(review.detail,/循环组 g1（流程 1、3） 持续循环，间隔 15 秒/)
  assert.match(review.detail,/流程 2 持续循环，间隔 10 秒/)
  assert.match(review.detail,/手动停止或满足退出条件/)
  const group={group:'g2'}
  const continuous=await send('create_assistant',{...assistant,nodes:[
    {workflow:flow,...first,loop:group},{workflow:flow,...second,loop:group}
  ]})
  assert.deepEqual(continuous.loops,[{...group,nodes:[1,2],count:0,interval_seconds:10}])
  assert.equal((await send('describe_resource',{resource:continuous.ref})).can_run,false)
  await assert.rejects(send('run_assistant',{resource:continuous.ref,inputs:{text:'text'}}),{code:'REQUIRES_DESKTOP'})
})

test('MCP 在保存审批前拦截非法组名、单成员组、冲突设置和折叠后的环',async()=>{
  const {state,send}=setup()
  const node=(loop,depends_on=[])=>({workflow:flow,...first,depends_on,loop})
  const create=(...nodes)=>send('create_assistant',{...assistant,nodes})
  for(const group of ['','1g','a b','a'.repeat(33),null,1])
    await assert.rejects(create(node({group}),node({group})),{code:'INVALID_ARGUMENT'})
  const loop={group:'g1'}
  await assert.rejects(create(node(loop)),/循环组/)
  await assert.rejects(create(node(loop),node({...loop,interval_seconds:4})),/循环组/)
  await assert.rejects(create(node(loop),{workflow:flow,...second},node(loop,[2])),/相互依赖/)
  assert.equal(state.reviews.length,0)
  assert.equal(state.writes.length,0)
})

test('持续循环只能在桌面端启动，有限循环需展示运行范围并保留空结果',async()=>{
  const {state,send}=setup()
  const {ref:resource}=await send('create_assistant',{...assistant,nodes:[{...first,workflow:flow,loop:{interval_seconds:10}}]})
  assert.equal((await send('describe_resource',{resource})).can_run,false)
  await assert.rejects(send('run_assistant',{resource,inputs:{text:'text'}}),{code:'REQUIRES_DESKTOP'})
  assert.equal(state.runs.length,0)
  assert.deepEqual(state.reviews.map(r=>r.action),['save'])
  // Simulate loading a saved assistant created before counted loops were retired.
  const finite=await send('create_assistant',{...assistant,nodes:[{...first,workflow:flow},{...second,workflow:flow}]})
  state.rows.at(-1).nodes[0].loop={count:3,interval_seconds:10}
  state.outputs={}
  const result=await send('run_assistant',{resource:finite.ref,inputs:{text:'text'}})
  assert.deepEqual(result.outputs,{})
  assert.equal(state.runs.length,1)
  assert.equal(state.reviews.at(-1).action,'output')
  assert.match(state.reviews[2].detail,/循环 3 次，间隔 10 秒/)
  assert.match(state.reviews[2].detail,/空轮也计数/)
  assert.match(state.reviews[2].detail,/设有连线条件时按条件执行/)
  assert.match(state.reviews[2].detail,/本轮结束条件.*等待指定间隔后从循环起点重新执行/)
})
