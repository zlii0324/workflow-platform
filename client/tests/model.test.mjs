import test from 'node:test'
import assert from 'node:assert/strict'
import {compose,initial,parseObject,nextPatch,isLocal} from '../src/model.ts'
import {refreshDraftReferences} from '../src/generated.ts'
const schema={type:'object',properties:{text:{type:'string',description:'text'}},required:['text']}
const s={uuid:'id',version:'1.0.0',kind:'step',input_schema:schema,output_schema:schema}
test('同版多次使用时区分节点实例并锁定版本',()=>{
 const graph=compose('workflow',[s,s]); const [a,b]=graph.nodes
 assert.notEqual(a.id,b.id)
 assert.equal(a.version,s.version)
 assert.deepEqual(b.depends_on,[a.id])
 assert.equal(b.bindings.text.node,a.id)
 assert.equal(graph.outputs.text.node,b.id)
})
test('正确处理助手与流程层级',()=>{
 const flow={...s,kind:'workflow'}
 assert.equal(compose('assistant',[flow,flow]).nodes[1].bindings.text.node,'n1')
 assert.throws(()=>compose('assistant',[s]),/层级|类型/)
 assert.throws(()=>compose('workflow',[]),/至少/)
})
test('拒绝未映射输入与错误 JSON 根结构',()=>{
 assert.throws(()=>compose('workflow',[s,{...s,input_schema:{properties:{a:{type:'integer'}}}}]),/同名/)
 assert.deepEqual(parseObject(initial(schema)),{text:''})
 assert.throws(()=>parseObject('[]'))
})
test('修订使用该 UUID 和主次版本下的最大修订号，保留历史绑定',()=>{
 const graph=compose('workflow',[s])
 const lib=[s,{...s,version:'1.0.9'},{...s,version:'1.0.10'},{...s,version:'1.1.20'},{...s,uuid:'other',version:'1.0.15'}]
 assert.equal(nextPatch(s,lib),'1.0.11')
 assert.equal(nextPatch(s,[]),'1.0.1')
 assert.equal(graph.nodes[0].version,'1.0.0')
})
test('只允许本地和生成的资源参与编辑和运行',()=>{
 assert.equal(isLocal({origin:'local'}),true)
 assert.equal(isLocal({origin:'generated'}),true)
 assert.equal(isLocal({origin:'imported'}),false)
 assert.equal(isLocal({}),false)
})

test('恢复草稿时关联更新后的本机流程和步骤，保留循环、生成内容与只读引用',()=>{
  const node={uuid:'flow',version:'1.0.0',loop:{count:3,interval_seconds:2}}
  const generated={uuid:'generated',version:'1.0.0'}
  const imported={uuid:'imported',version:'1.0.0'}
  const draft={graph:[node,generated,imported],generatedWorkflows:[{...generated,nodes:[s]}]}
  const library=[{...node,version:'1.0.1',origin:'local'},{...s,version:'1.0.2',origin:'generated'},
    {...imported,version:'1.0.3',origin:'imported'}]
  const result=refreshDraftReferences(draft,library)
  assert.deepEqual(result.graph,[{...node,version:'1.0.1'},generated,imported])
  assert.deepEqual(result.generatedWorkflows[0].nodes,[{...s,version:'1.0.2'}])
  assert.equal(node.version,'1.0.0')
  assert.equal(s.version,'1.0.0')
  assert.equal(refreshDraftReferences(result,library),result)
})
