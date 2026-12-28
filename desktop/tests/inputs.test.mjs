import test from 'node:test'
import assert from 'node:assert/strict'
import {defaults,emptyValue,hasSecrets,validateInputs} from '../src/inputModel.ts'
import {previousNodes} from '../src/debug.ts'

const rule={type:'object',required:['name'],properties:{
  name:{type:'string',minLength:1},limit:{type:'integer',minimum:0,maximum:5,default:0},
  enabled:{type:'boolean',default:false},strategy:{type:'string',enum:['a','b'],default:'a'}
}}
const schema={type:'object',additionalProperties:false,properties:{
  entries:{type:'array',items:rule},options:rule,empty:{type:'null',default:null}
}}
test('递归回填默认值，保留零、false 和显式 null',()=>{
  const data={entries:[{name:'A'},{name:'B',enabled:true}]}
  const full=validateInputs(schema,JSON.stringify(data))
  assert.deepEqual(full,{entries:[{name:'A',limit:0,enabled:false,strategy:'a'},
    {name:'B',limit:0,enabled:true,strategy:'a'}],empty:null})
  assert.deepEqual(defaults(schema,data),full)
  assert.equal(data.entries[0].limit,undefined)
  assert.equal(defaults({type:'string',default:'abc'},null),null)
  assert.deepEqual(emptyValue(rule),{limit:0,enabled:false,strategy:'a'})
})
test('运行前检查必填、数组下标、数值、枚举和错误 JSON',()=>{
  for(const [json,pattern] of [
    ['{"entries":[{}]}',/entries\[0\].*name/],
    ['{"options":{"name":""}}',/name/],
    ['{"options":{"name":"A","limit":4.2}}',/整数/],
    ['{"options":{"name":"A","limit":6}}',/不能大于/],
    ['{"options":{"name":"A","strategy":"x"}}',/可选值/],
    ['{"options":{"name":"A","enabled":"true"}}',/boolean/],
    ['{"unknown":0}',/未声明/],['[',/JSON/],['[]',/JSON/]
  ])assert.throws(()=>validateInputs(schema,json),pattern)
})
test('嵌套敏感字段禁止切换到 JSON，不将敏感默认值填入',()=>{
  const secret={type:'string','x-ui':{widget:'password'},default:'hidden'}
  const data={type:'object',properties:{rows:{type:'array',items:{type:'object',properties:{password:secret}}}}}
  assert.ok(hasSecrets(data))
  assert.equal(hasSecrets(schema),false)
  assert.deepEqual(defaults(data,{rows:[{}]}),{rows:[{}]})
})

const source=node=>({source:'node',node,path:'/out'})
const nodes=[{id:'a'},{id:'b'},{id:'c',bindings:{x:source('a')}},{id:'d',depends_on:['c','b'],bindings:{x:source('b')}},{id:'e'}]
test('指定起点跳过无关分支，只补齐下游和最终输出依赖的跳过节点',()=>{
  const spec={kind:'assistant',nodes,outputs:{extra:source('e')}}
  assert.deepEqual(previousNodes(spec,'c').map(n=>n.id),['b','e'])
  assert.deepEqual(previousNodes(spec,'d').map(n=>n.id),['e'])
  assert.deepEqual(previousNodes(spec,'b').map(n=>n.id),['e'])
})
test('流程按顺序执行，助手按依赖图执行',()=>{
  const spec={kind:'workflow',nodes,outputs:{out:source('e')}}
  assert.deepEqual(previousNodes(spec,'c').map(n=>n.id),['b'])
  assert.deepEqual(previousNodes(spec,'a'),[])
})
