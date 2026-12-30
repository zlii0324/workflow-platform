import test from 'node:test'
import assert from 'node:assert/strict'
import {instruction,planningInstruction,implementationInstruction,examples} from '../prompts.cjs'
import {tools} from '../mcp-tools.cjs'

function checkListenerCode(text){
  assert.ok(text.includes('context.get("long_running")'))
  assert.ok(text.includes('context["stop_requested"]()'))
  assert.match(text,/流式读取设置短超时/)
  assert.match(text,/禁止硬编码、记录或返回凭据/)
  assert.match(text,/普通运行只作一次/)
  assert.match(text,/不新增运行模式字段/)
}
function checkListenerPlan(text){
  assert.match(text,/仅当用户明确要求长期监听/)
  assert.match(text,/监听期间不会触发下游节点/)
  assert.match(text,/x-sensitive=true/)
  assert.match(text,/普通任务保持单次执行/)
}

test('单次生成和渐进式规划区分监听与普通步骤，规划阶段不提供运行代码',()=>{
  for(const kind of ['step','workflow','assistant']){
    const single=instruction(kind,'',false)
    checkListenerPlan(single)
    checkListenerCode(single)
    const plan=planningInstruction(kind,'',12)
    checkListenerPlan(plan)
    assert.doesNotMatch(plan,/stop_requested|long_running/)
  }
  checkListenerCode(implementationInstruction(''))
  assert.doesNotMatch(examples.step.code,/stop_requested|long_running/)
})

test('助手生成与 OpenCode 说明周期检查绑定下游和脚本监听的差异',()=>{
  const create=tools.find(t=>t.name==='create_assistant')
  for(const text of [instruction('assistant',''),planningInstruction('assistant','',12),create.description]){
    assert.ok(text.includes('"loop":{"count":0,"interval_seconds":10}'))
    assert.ok(text.includes('"loop":{"group":"g1","count":0,"interval_seconds":10}'))
    assert.match(text,/每组至少两个流程/)
    assert.match(text,/全组完成后才触发组外下游/)
    assert.match(text,/整组只等待一次/)
    assert.match(text,/每轮输出按绑定传给所有下游/)
    assert.match(text,/定时查邮件/)
    assert.match(text,/普通节点省略 loop/)
    assert.doesNotMatch(text,/恰好三个字段/)
  }
  const {loop,workflow}=create.inputSchema.properties.nodes.items.properties
  assert.equal(loop.properties.count.default,0)
  assert.equal(loop.properties.interval_seconds.default,10)
  assert.equal(loop.properties.group.pattern,'^[a-zA-Z][a-zA-Z0-9_-]{0,31}$')
  assert(!Object.hasOwn(workflow.properties.nodes.items.properties,'loop'))
  assert.match(implementationInstruction(''),/定时轮询由平台调度/)
})

test('OpenCode 各层内联步骤都有停止约定，未开放长期运行参数或工具',()=>{
  const lookup=name=>tools.find(t=>t.name===name)
  for(const kind of ['step','workflow','assistant']){
    const tool=lookup('create_'+kind)
    checkListenerPlan(tool.description)
    let def=tool.inputSchema.properties
    if(kind==='assistant')def=def.nodes.items.properties.workflow.properties
    if(kind!=='step')def=def.nodes.items.properties.step.properties
    checkListenerCode(def.code.description)
    for(const key of ['resident','stop_requested','long_running'])assert.ok(!(key in def))
  }
  const run=lookup('run_assistant')
  assert.match(run.description,/桌面端「助手库」中启动/)
  assert.deepEqual(Object.keys(run.inputSchema.properties).sort(),['inputs','request_id','resource'])
  assert.ok(!tools.some(t=>/resident/.test(t.name)))
})
