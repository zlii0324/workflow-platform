import test from 'node:test'
import assert from 'node:assert/strict'
import {accepts,compileGraph} from '../src/graph.ts'

const ref={uuid:'step-id',version:'1.0.2'}
const field=(type,extra={})=>({type,description:'说明',...extra})
const text=field('string'),integer=field('integer'),number=field('number')
const schema=(properties,required=Object.keys(properties))=>({type:'object',properties,required,additionalProperties:false})
const part=(inputs={text},outputs={text},kind='step')=>({...ref,kind,input_schema:schema(inputs),output_schema:schema(outputs)})
const flow=(inputs,outputs)=>part(inputs,outputs,'workflow')
const card=(id,depends_on=[],bindings={})=>({...ref,id,x:120,y:80,depends_on,bindings})
const node=(node,path)=>({source:'node',node,path})
const input=path=>({source:'input',path})
const constant=value=>({source:'constant',value})

test('乱序拖入的节点按拓扑排序，保留版本、确认标记、坐标和字段绑定',()=>{
  const a=card('n1'),b={...card('n2',['n1']),x:456,confirm_required:true}
  const graph=compileGraph('workflow',[b,a],[part({amount:number,note:text},{result:text}),part({text},{amount:integer})])
  assert.deepEqual(graph.nodes.map(n=>n.id),['n1','n2'])
  assert.deepEqual(graph.nodes[1],{...b,bindings:{amount:node('n1','/amount'),note:input('/note')}})
  assert.deepEqual(graph.input_schema.required,['text','note'])
  assert.deepEqual(graph.outputs,{result:node('n2','/result')})
  assert.deepEqual(b.bindings,{})
})

test('流程优先选择最近兼容输出，允许引用更早的上游',()=>{
  const cards=[card('a'),card('b',['a']),card('c',['b'])]
  const graph=compileGraph('workflow',cards,[part({},{x:text,y:integer}),part({},{x:text,y:text}),part({x:text,y:number})])
  assert.deepEqual(graph.nodes[2].bindings,{x:node('b','/x'),y:node('a','/y')})
  assert.equal(graph.input_schema.description,'无需输入')
})

test('汇合助手可显式映射不同前驱和常量，并禁止引用未连接的分支',()=>{
  const join=card('n3',['n1','n2'],{a:node('n1','/result'),b:node('n2','/result'),debug:constant(false)})
  const parts=[flow({text},{result:text}),flow({text},{result:text}),flow({a:text,b:text,debug:field('boolean')},{done:text})]
  const cards=[card('n1'),card('n2'),join]
  const graph=compileGraph('assistant',cards,parts)
  assert.deepEqual(graph.input_schema.required,['text'])
  assert.deepEqual(graph.nodes[2].bindings,join.bindings)
  assert.deepEqual(graph.outputs,{done:node('n3','/done')})
  join.depends_on=['n1']
  assert.throws(()=>compileGraph('assistant',cards,parts),/前驱/)
})

test('并行分支区分同名不兼容输入和输出，避免已有字段名冲突',()=>{
  const graph=compileGraph('assistant',[card('n1'),card('n2')],[
    flow({text,n2_text:text},{result:text,n1_result:text}),flow({text:integer},{result:number})])
  assert.deepEqual(graph.nodes[1].bindings.text,input('/n2_text_2'))
  assert.equal(graph.input_schema.properties.n2_text_2.type,'integer')
  assert.deepEqual(graph.outputs,{n1_result_2:node('n1','/result'),n1_result:node('n1','/n1_result'),n2_result:node('n2','/result')})
  assert.equal(graph.output_schema.properties.n2_result.type,'number')
})

test('手动输入别名优先，保留枚举、默认值和可选状态',()=>{
  const mode=field('string',{default:'test',enum:['test','prod']})
  const b={...part(),input_schema:schema({mode},[])}
  const graph=compileGraph('workflow',[card('a'),card('b',['a'],{mode:input('/text')})],[part(),b])
  assert.deepEqual(graph.nodes[0].bindings.text,input('/a_text'))
  assert.deepEqual(graph.input_schema.properties.text,mode)
  assert.deepEqual(graph.input_schema.required,['a_text'])
  assert.throws(()=>compileGraph('workflow',[card('a',[],{text:input('/a/b')})],[part()]),/输入路径/)
})

test('检查复杂类型、手动路径、常量和敏感字段',()=>{
  const source=part({},{row:field('object',{properties:{score:number},required:['score']})})
  const run=(binding,goal)=>compileGraph('workflow',[card('a'),card('b',['a'],{value:binding})],[source,part({value:goal})])
  assert.deepEqual(run(node('a','/row/score'),number).nodes[1].bindings.value,node('a','/row/score'))
  assert.throws(()=>run(node('a','/row/score'),integer),/a\.row\.score 为 number，b\.value 需要 integer/)
  assert.throws(()=>run(node('a','/row/missing'),text),/不存在。请检查 a\.row\.missing/)
  assert.throws(()=>run(node('a','/row'),field('object',{properties:{score:integer},required:['score']})),/类型/)
  assert.throws(()=>run(constant('abc'),field('string',{'x-sensitive':true})),/敏感/)
  assert.throws(()=>run(constant(1.5),integer),/固定值/)
  assert.throws(()=>run(constant(['a',3]),field('array',{items:text})),/固定值/)
  assert.throws(()=>run(constant('x'),field('string',{'x-sources':['node']})),/来源/)
})

function rejectBinding(source,target,reason){
  const cards=[card('n2'),card('n3',['n2'],{rows:node('n2','/records')})]
  const parts=[part({},{records:source}),part({rows:target})]
  assert.equal(accepts(source,target),false)
  assert.throws(()=>compileGraph('workflow',cards,parts),{
    message:'n3.rows 和上游字段类型不兼容。'+reason
  })
}

test('数组绑定指出具体元素和对象字段，不回显默认值、枚举或描述',()=>{
  const list=items=>field('array',{items})
  const rows=amount=>list(schema({details:list(schema({amount}))}))
  const sensitive=field('string',{'x-sensitive':true,description:'私密说明',default:'私密默认值',enum:['私密枚举']})
  rejectBinding(rows(sensitive),rows(number),
    'n2.records[].details[].amount 为 string，n3.rows[].details[].amount 需要 number。')
  rejectBinding(list(),list(number),'n2.records[] 未声明类型，n3.rows[] 需要 number。')
  assert.equal(accepts(rows(integer),rows(number)),true)
  assert.equal(accepts(list(text),list()),true)
})

test('对象绑定区分必填字段缺失、可选和下游禁止额外字段',()=>{
  const rows=(props,required)=>field('array',{items:schema(props,required)})
  const target=rows({name:text})
  rejectBinding(rows({}),target,'n2.records[] 缺少必填字段 name，n3.rows[].name 必须提供。')
  rejectBinding(rows({name:text},[]),target,'n2.records[].name 是可选字段，n3.rows[].name 是必填字段。')
  rejectBinding(rows({name:text,extra:number}),target,'n3.rows[] 不允许额外字段 n2.records[].extra。')
  assert.equal(accepts(rows({}),rows({name:text},[])),true)
})

test('文件绑定区分普通字符串、文件、另存为和扩展名范围',()=>{
  const file=field('string',{'x-ui':{widget:'file',accept:'*.CSV,.xlsx'}})
  const pdf=field('string',{format:'file',accept:['.pdf']})
  const save=field('string',{'x-data-type':'save_file'})
  rejectBinding(text,file,'n2.records 为 string，n3.rows 需要 file（文件）。')
  rejectBinding(file,save,'n2.records 为 file（文件），n3.rows 需要 save-file（另存为）。')
  rejectBinding(pdf,file,'n2.records 的文件扩展名为 .pdf，n3.rows 只接受 .csv、.xlsx。')
  assert.equal(accepts(file,field('string',{format:'file',accept:['.xlsx']})),true)
  assert.equal(accepts(save,field('string',{format:'save-file'})),true)
})

test('拒绝循环、断开、重复、悬空、版本错配和流程分叉',()=>{
  const check=(cards,pattern)=>assert.throws(()=>compileGraph('workflow',cards,cards.map(()=>part())),pattern)
  check([],/至少/)
  check([card('a',['b']),card('b',['a'])],/环路/)
  check([card('a'),card('b')],/单链/)
  check([card('a'),card('a')],/重复/)
  check([card('a'),card('b',['a','a'])],/重复/)
  check([card('a',['b'])],/不存在/)
  check([card('a'),card('b',['a']),card('c',['a'])],/单链/)
  check([{...card('a'),version:'2.0.0'}],/版本/)
  assert.throws(()=>compileGraph('workflow',[card('a')],[flow()]),/层级/)
})

test('文件输出可接下游，另存为各自选择，不能把路径作为固定值',()=>{
  const file=field('string',{format:'file',accept:['.xlsx']})
  const dest=field('string',{format:'save-file',accept:['.xlsx']})
  const io={source:file,destination:dest}
  const sequence=[part(io,{result:file}),part(io,{result:file})]
  const cards=[card('a'),card('b',['a'],{source:node('a','/result')})]
  const graph=compileGraph('workflow',cards,sequence)
  assert.deepEqual(graph.nodes[1].bindings,{source:node('a','/result'),destination:input('/b_destination')})
  assert.deepEqual(graph.output_schema.properties.result,file)
  assert.deepEqual(graph.input_schema.properties.source,file)
  assert.equal(graph.input_schema.properties.b_destination.format,'save-file')
  assert.throws(()=>compileGraph('workflow',[card('a',[],{source:constant('demo.xlsx')})],[sequence[0]]),/固定值/)
  assert.throws(()=>compileGraph('workflow',cards,[part(io,{result:text}),sequence[1]]),/不兼容/)
  const branches=compileGraph('assistant',[card('a'),card('b')],[flow(io,{result:file}),flow(io,{result:file})])
  assert.deepEqual(branches.input_schema.required,['source','destination','b_destination'])
})
