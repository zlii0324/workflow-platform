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
      if(req.action==='run'){state.runs.push(req);return ok({result:'approved-output'})}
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

test('MCP 仅在登录后主动开启，离线阻止工具，切换账号旧连接不可用',async()=>{
  const user={uuid:'08e82bec-6167-4c85-9e4a-308ae30d0738',is_active:true}
  const leases=[]
  let offline=false,closed=0
  const {request}=createWorkspace({
    url:'http://127.0.0.1:8012',home:'local',
    async fetchImpl(){
      if(offline)throw Error('offline')
      return Response.json({user,token:'private'})
    },
    async openMcp({access}){
      leases.push(access)
      return {status:{enabled:true},close(){closed++},decide(){return false}}
    },
    async send(req){assert.equal(req.action,'list');return {ok:true,data:[]}},
    confirmRun:async()=>false
  })
  const go=(action,extra={})=>request({action,...extra})
  const login=()=>go('login',{login:'sample',password:'test'})
  assert.equal((await go('mcpEnable')).code,'AUTH_REQUIRED')
  await login()
  assert.equal((await go('mcpStatus')).data.enabled,false)
  assert.equal((await go('mcpEnable')).data.enabled,true)
  assert.equal((await go('mcpEnable')).data.enabled,true)
  assert.equal(leases.length,1)
  const ask=(action='list')=>leases[0]({action},new AbortController().signal)
  assert.equal((await ask('upload')).ok,false)
  assert.equal((await ask()).ok,true)
  assert.equal((await go('validate',{external:true})).ok,false)
  assert.equal((await go('run',{external:true,approved:true})).ok,false)
  offline=true
  assert.equal((await ask()).code,'UNAVAILABLE')
  offline=false
  await go('mcpDisable')
  assert.equal(closed,1)
  await go('mcpEnable')
  assert.equal((await ask()).ok,false)
  await go('logout')
  assert.equal(closed,2)
  await login()
  assert.equal((await go('mcpStatus')).data.enabled,false)
  assert.equal((await ask()).ok,false)
})
