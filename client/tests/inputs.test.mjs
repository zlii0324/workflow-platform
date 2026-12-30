import test from 'node:test'
import assert from 'node:assert/strict'
import {defaults,emptyValue,fileOptions,hasSecrets,outputFiles,validateInputs} from '../src/inputModel.ts'
import {debugScope,loopSchedules,loopScheduleName} from '../src/debug.ts'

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
  assert.deepEqual(debugScope(spec,'c').active,new Set(['c','d']))
  assert.deepEqual(debugScope(spec,'a').active,new Set(['a','c','d']))
  assert.deepEqual(debugScope(spec,'c').previous.map(n=>n.id),['b','e'])
  assert.deepEqual(debugScope(spec,'d').previous.map(n=>n.id),['e'])
  assert.deepEqual(debugScope(spec,'b').previous.map(n=>n.id),['e'])
})
test('流程按顺序执行，助手按依赖图执行',()=>{
  const spec={kind:'workflow',nodes,outputs:{out:source('e')}}
  assert.deepEqual(debugScope(spec,'c').previous.map(n=>n.id),['b'])
  assert.deepEqual(debugScope(spec,'a').previous,[])
})

test('组内流程共用一条计划，指定起点只保留可达成员和必要的上游输出',()=>{
  const loop={group:'g1',count:0,interval_seconds:10}
  const spec={kind:'assistant',nodes:[
    {id:'check',uuid:'poll',version:'1',loop},
    {id:'other',uuid:'poll',version:'1',loop:{count:0,interval_seconds:10}},
    {id:'subject',uuid:'subject',version:'1',loop,bindings:{in:source('check')}},
    {id:'body',uuid:'body',version:'1',loop,depends_on:['check']},
    {id:'join',bindings:{a:source('subject'),b:source('body')}}
  ]}
  const names={'poll@1':'检查邮件','subject@1':'分析主题','body@1':'分析正文'}
  const all=loopSchedules(spec)
  assert.deepEqual(all.map(row=>row.nodes.map(n=>n.id)),[['check','subject','body'],['other']])
  assert.deepEqual(all.map(row=>loopScheduleName(row,names)),['循环组 1 · 检查邮件、分析主题、分析正文','检查邮件'])
  const {active,previous}=debugScope(spec,'subject')
  assert.deepEqual([...active],['subject','join'])
  assert.deepEqual(previous.map(n=>n.id),['body'])
  assert.deepEqual(loopSchedules(spec,active).map(row=>loopScheduleName(row,names)),['循环组 1 · 分析主题'])
  assert.deepEqual(loopSchedules(spec,debugScope(spec,'join').active),[])
})

test('文件选择使用原生打开与另存为，扩展名去重并兼容已有配置',()=>{
  const read={type:'string',format:'file',accept:['.xlsx','.CSV','*.XLSX']}
  assert.deepEqual(fileOptions(read),{save:false,accept:['.xlsx','.csv']})
  assert.deepEqual(fileOptions({type:'string',format:'save-file'}),{save:true,accept:[]})
  assert.deepEqual(fileOptions({type:'string','x-ui':{widget:'save_file',accept:'xlsx, .csv'}}),{save:true,accept:['.xlsx','.csv']})
  assert.equal(fileOptions({type:'string'}),undefined)
  assert.equal(fileOptions({...read,'x-sensitive':true}),undefined)
  assert.equal(fileOptions({...read,type:'integer'}),undefined)
})
test('手填文件路径及原始 JSON 均检查嵌套扩展名，保留路径原文',()=>{
  const rule={type:'object',properties:{
    paths:{type:'array',items:{type:'string',format:'file',accept:['.xlsx']}},
    output:{type:'string',format:'save-file',accept:['.csv']}
  }}
  const value={paths:['C:\\用户\\日报 A.XLSX'],output:'/Users/工作/整理结果.csv'}
  assert.deepEqual(validateInputs(rule,JSON.stringify(value)),value)
  assert.throws(()=>validateInputs(rule,'{"paths":["foo.xlsx.exe"]}'),/paths\[0\].*xlsx/)
  assert.throws(()=>validateInputs(rule,'{"output":"test.xls"}'),/output.*csv/)
  assert.throws(()=>validateInputs(rule,'{"output":" "}'),/路径/)
})
test('只展示声明的输出文件，递归处理数组与对象并跳过敏感路径',()=>{
  const file={type:'string',format:'file'}
  const schema={type:'object',properties:{
    reports:{type:'array',items:{type:'object',properties:{path:file}}},
    message:{type:'string'},password:{...file,writeOnly:true}
  }}
  assert.deepEqual(outputFiles(schema,{reports:[{path:'a.xlsx'},{path:'b.csv'}],message:'c.xls',password:'private'}),[
    {field:'reports[0].path',path:'a.xlsx'},{field:'reports[1].path',path:'b.csv'}
  ])
})
