import test from 'node:test'
import assert from 'node:assert/strict'
import {instruction,planningInstruction,implementationInstruction,examples} from '../prompts.cjs'
import {tools} from '../mcp-tools.cjs'

function checkListenerCode(text){
  assert.match(text,/查不到新数据时仍返回符合 output_schema 的字典/)
  assert.match(text,/禁止用报错或返回 None 表示无数据，真实异常须正常报错/)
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
    assert.match(text,/从某个前驱读取的本轮字段全为空，平台自动跳过/)
    assert.match(text,/空对象、空数组、空白文本和 null 视为空，0 和 false 有效/)
    assert.match(text,/并行汇合不沿用上轮结果，独立分支照常执行/)
    assert.match(text,/空轮也继续循环/)
    assert.match(text,/只有手动停止或满足「退出循环」条件/)
    assert.match(text,/草稿中的持续循环只试一轮/)
    assert.ok(text.includes('{"emails": []}'))
    assert.match(text,/只绑定邮件列表，不绑定 count/)
    assert.match(text,/将全部流程放入同一循环组/)
    assert.match(text,/从循环起点的第一步重新执行/)
    assert.match(text,/「本轮结束」不停止持续循环/)
    assert.match(text,/有数据的分支仍按连线条件执行.*全为空.*「始终执行」.*跳过/)
    assert.match(text,/定时查邮件/)
    assert.match(text,/普通节点省略 loop/)
    assert.doesNotMatch(text,/恰好三个字段/)
  }
  for(const text of [instruction('assistant',''),planningInstruction('assistant','',12)]){
    assert.match(text,/助手画布设置，不要在方案中输出 conditions、end_round/)
  }
  assert.doesNotMatch(create.description,/不要在方案中输出 conditions/)
  assert.match(create.description,/conditions.*regex.*RE2/)
  const {loop,workflow,conditions,end_round,exit_loop}=create.inputSchema.properties.nodes.items.properties
  assert.deepEqual(Object.keys(loop.properties).sort(),['count','group','interval_seconds'])
  assert.equal(loop.properties.count.default,0)
  assert.equal(loop.properties.count.maximum,0)
  assert.equal(loop.properties.interval_seconds.default,10)
  assert.equal(loop.properties.group.pattern,'^[a-zA-Z][a-zA-Z0-9_-]{0,31}$')
  for(const rule of [conditions.additionalProperties,end_round,exit_loop]){
    assert(rule.properties.op.enum.includes('regex'))
    assert.equal(rule.properties.value.maxLength,1024)
  }
  assert(!exit_loop.properties.op.enum.includes('always'))
  for(const field of ['loop','conditions','end_round','exit_loop'])assert(!Object.hasOwn(workflow.properties.nodes.items.properties,field))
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
  assert.match(run.description,/成功结果可为空对象/)
  assert.deepEqual(Object.keys(run.inputSchema.properties).sort(),['inputs','request_id','resource'])
  assert.ok(!tools.some(t=>/resident/.test(t.name)))
})
