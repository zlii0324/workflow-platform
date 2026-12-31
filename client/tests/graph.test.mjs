import test from 'node:test'
import assert from 'node:assert/strict'
import {accepts,compileGraph,loopScope} from '../src/graph.ts'
import {afterRemoval,editableLoops,nextGroupId,setLoopGroup,updateLoop} from '../src/loopGroups.ts'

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

test('助手连线保留条件和映射，拒绝无效来源、错误类型及敏感比较值',()=>{
  const poll=card('poll'),child=card('process',['poll'])
  const props={text,private:field('string',{writeOnly:true}),count:integer,
    state:field('object',{properties:{ready:field('boolean')}})}
  const parts=[flow(undefined,props),flow()]
  const compile=conditions=>compileGraph('assistant',[poll,{...child,conditions}],parts)
  for(const rule of [{op:'always'},{op:'empty'},{op:'not_empty',path:'/text'},
    {op:'eq',path:'/state/ready',value:false},{op:'ne',path:'/count',value:0}]){
    const spec=compile({poll:rule})
    assert.deepEqual(spec.nodes[1].conditions,{poll:rule})
    assert.deepEqual(spec.nodes[1].bindings.text,node('poll','/text'))
    assert.deepEqual(compileGraph('assistant',spec.nodes,parts),spec)
  }
  assert.throws(()=>compile({missing:{op:'empty'}}),/连线/)
  for(const rule of [{op:'empty',path:'/missing'},{op:'eq',path:'/private',value:'x'},
    {op:'eq',path:'/count',value:'0'},{op:'ne',path:'/state/ready',value:0},
    {op:'eq',path:'/text'},{op:'unknown'},{op:'always',path:'/text'}]){
    assert.throws(()=>compile({poll:rule}))
  }
  assert.throws(()=>compileGraph('workflow',[poll,{...child,conditions:{poll:{op:'empty'}}}],[part(),part()]),/助手/)
})

test('正则条件可用于连线、本轮结束和退出循环，限普通文本字段并保留转义',()=>{
  const rule={op:'regex',path:'/mail/subject',value:'(?i)工单\\s+#\\d{3}\\b'}
  const poll={...card('poll'),loop:{count:0,interval_seconds:10},end_round:rule,exit_loop:rule}
  const child=card('analyze',['poll'])
  const props={text,mail:field('object',{properties:{subject:text}}),count:integer,
    private:field('string',{writeOnly:true}),attachment:field('string',{format:'file'}),
    hidden:field('object',{'x-sensitive':true,properties:{title:text}})}
  const parts=[flow(undefined,props),flow()]
  const compile=predicate=>compileGraph('assistant',[poll,{...child,conditions:{poll:predicate}}],parts)
  const graph=compile(rule)
  assert.deepEqual(graph.nodes[0].end_round,rule)
  assert.deepEqual(graph.nodes[0].exit_loop,rule)
  assert.deepEqual(graph.nodes[1].conditions,{poll:rule})
  assert.deepEqual(compileGraph('assistant',graph.nodes,parts),graph)
  for(const path of [undefined,'/count','/private','/attachment','/hidden/title','/mail','/missing']){
    assert.throws(()=>compile({...rule,path}))
  }
  for(const value of [false,3,undefined,'','字'.repeat(1025)])assert.throws(()=>compile({...rule,value}))
  assert.throws(()=>compile({op:'regex',path:'/text'}))
})

test('循环流程、组内流程和跟随者均可指向本轮结束，脱离循环后拒绝无效条件',()=>{
  const loop={group:'g1',count:0,interval_seconds:10}
  const poll={...card('poll'),loop,end_round:{op:'empty',path:'/text'}}
  const other={...card('other'),loop}
  const check={...card('check',['other']),end_round:{op:'eq',path:'/text',value:'stop'}}
  const parts=[flow(),flow(),flow()]
  const graph=compileGraph('assistant',[poll,other,check],parts)
  assert.deepEqual(graph.nodes.map(n=>n.end_round),[poll.end_round,undefined,check.end_round])
  assert.deepEqual(compileGraph('assistant',graph.nodes,parts),graph)
  assert.throws(()=>compileGraph('assistant',[poll,other,{...check,depends_on:[]}],parts),/循环范围/)
  assert.throws(()=>compileGraph('assistant',[{...poll,loop:undefined}],[flow()]),/循环范围/)
  assert.throws(()=>compileGraph('assistant',[{...poll,end_round:{op:'eq',path:'/missing',value:'x'}},other,check],parts),/不存在/)
})

test('退出循环独立于本轮结束，覆盖同组成员与跟随节点，校验输出类型与作用域',()=>{
  const loop={group:'g1',count:0,interval_seconds:10}
  const poll={...card('poll'),loop,end_round:{op:'empty'},exit_loop:{op:'eq',path:'/text',value:'done'}}
  const other={...card('other'),loop}
  const check={...card('check',['other']),exit_loop:{op:'not_empty',path:'/text'}}
  const child=flow({}, {text,private:field('string',{writeOnly:true})})
  const compile=(...cards)=>compileGraph('assistant',cards,cards.map(()=>child))
  const graph=compile(check,poll,other)
  assert.deepEqual(graph.nodes.map(n=>n.exit_loop),[poll.exit_loop,undefined,check.exit_loop])
  assert.deepEqual(graph.nodes[0].end_round,poll.end_round)
  assert.notEqual(graph.nodes[0].exit_loop,poll.exit_loop)
  assert.throws(()=>compile(poll,other,{...check,depends_on:[]}),/持续循环范围/)
  assert.throws(()=>compile({...check,depends_on:[],loop:{count:2,interval_seconds:1}}),/持续循环范围/)
  assert.throws(()=>compileGraph('workflow',[{...card('a'),exit_loop:poll.exit_loop}],[part()]),/持续循环范围/)
  for(const exit_loop of [null,{op:'always'},{op:'eq',path:'/text',value:0},{op:'empty',path:'/unknown'},
    {op:'ne',path:'/private',value:'hidden'},{op:'empty',value:true}]){
    assert.throws(()=>compile(poll,other,{...check,exit_loop}),/退出循环/)
  }
})

test('旧助手仅在编辑副本中转换为持续循环，保留间隔和组号',()=>{
  const old=[card('a'),{...card('b'),loop:{count:2,interval_seconds:12,group:'g1'}}]
  const next=editableLoops(old)
  assert.deepEqual(next[1].loop,{count:0,interval_seconds:12,group:'g1'})
  assert.equal(old[1].loop.count,2)
  assert.equal(next[0].loop,undefined)
})

test('画布只标识随上游重复的节点，分支汇合读取本轮两个输出，断开连线后重新计算',()=>{
  const poll={...card('poll'),loop:{count:0,interval_seconds:10}}
  const join=card('join',['topic','priority','config'],{
    subject:node('topic','/text'),level:node('priority','/text'),config:node('config','/text')
  })
  const cards=[join,card('priority',['poll']),card('topic',['poll']),card('config'),poll]
  const {repeated,followers}=loopScope(cards)
  assert.deepEqual(followers,new Set(['topic','priority','join']))
  assert.deepEqual(repeated,new Set(['poll',...followers]))
  const graph=compileGraph('assistant',cards,[flow({subject:text,level:text,config:text}),flow(),flow(),flow(),flow()])
  assert.deepEqual(graph.nodes.find(n=>n.id==='join').bindings,join.bindings)
  for(const id of ['topic','priority']){
    const child=graph.nodes.find(n=>n.id===id)
    assert.deepEqual(child.bindings.text,node('poll','/text'))
    assert.equal(child.loop,undefined)
  }
  cards[1].depends_on=[]
  assert.deepEqual(loopScope(cards).followers,new Set(['topic','join']))
  poll.loop.count=1
  assert.equal(loopScope(cards).repeated.size,0)
})

test('同一流程多处引用时，各自的循环模式、间隔和下游映射可重新编译',()=>{
  const finite={count:3,interval_seconds:1},continuous={count:0,interval_seconds:86400}
  const cards=[{...card('a'),loop:finite},{...card('b',['a']),loop:continuous},card('c')]
  const parts=cards.map(()=>flow())
  const graph=compileGraph('assistant',cards,parts)
  assert.deepEqual(graph.nodes[0].loop,finite)
  assert.deepEqual(graph.nodes[1].loop,continuous)
  assert.deepEqual(graph.nodes[1].bindings.text,node('a','/text'))
  assert(!Object.hasOwn(graph.nodes[2],'loop'))
  assert.deepEqual(compileGraph('assistant',JSON.parse(JSON.stringify(graph.nodes)),parts),graph)
  finite.count=10
  assert.equal(graph.nodes[0].loop.count,3)
})

test('仅助手的流程节点允许循环，次数及间隔必须为范围内的整数',()=>{
  const make=loop=>({...card('a'),loop})
  const valid={count:10000,interval_seconds:1}
  assert.throws(()=>compileGraph('workflow',[make(valid)],[part()]),/循环/)
  const compile=loop=>compileGraph('assistant',[make(loop)],[flow()])
  assert.deepEqual(compile(valid).nodes[0].loop,valid)
  for(const value of [null,{},false,{...valid,extra:1},{count:0},{interval_seconds:1}])
    assert.throws(()=>compile(value),/循环|次数/)
  for(const count of [-1,0.5,10001,false,'3',NaN])
    assert.throws(()=>compile({...valid,count}),/次数/)
  for(const interval_seconds of [-1,0,1.5,86401,true,'1',Infinity])
    assert.throws(()=>compile({...valid,interval_seconds}),/间隔/)
})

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

test('同一组内的多个流程共享一套循环设置，修改、移出和删除保留原始依赖',()=>{
  const cards=[card('a'),card('b',['a']),card('c'),card('d',['b']),card('e',['c'])]
  const loop={count:0,interval_seconds:10}
  const group=nextGroupId(cards)
  const grouped=setLoopGroup(cards,group,new Set(['a','b','c']),loop)
  assert.notEqual(nextGroupId(grouped),group)
  assert.deepEqual(loopScope(grouped).followers,new Set(['d','e']))
  assert.deepEqual(cards.map(c=>c.loop),cards.map(()=>undefined))
  const revised=updateLoop(grouped,grouped[1],{count:2,interval_seconds:5})
  const spec=compileGraph('assistant',revised,cards.map(()=>flow()))
  assert.deepEqual(spec.nodes.map(n=>n.depends_on),cards.map(n=>n.depends_on))
  assert.deepEqual(spec.nodes[1].bindings.text,node('a','/text'))
  assert.deepEqual(spec.nodes.slice(0,3).map(n=>n.loop),Array(3).fill({group,count:2,interval_seconds:5}))
  assert.deepEqual(updateLoop(revised,revised[2],undefined),cards)
  const smaller=setLoopGroup(revised,group,new Set(['a','b']),loop)
  assert.equal(smaller[2].loop,undefined)
  assert.deepEqual(loopScope(smaller).repeated,new Set(['a','b','d']))
  const single=afterRemoval(smaller.filter(n=>n.id!=='b'),group)
  assert.deepEqual(single[0].loop,loop)
})

test('不能创建单成员、不一致或会相互等待的循环组',()=>{
  const loop={count:2,interval_seconds:5,group:'g1'}
  const check=cards=>compileGraph('assistant',cards,cards.map(()=>flow()))
  const a={...card('a'),loop}, b={...card('b',['a']),loop}
  for(const group of ['','1g','_g','组','g 2','x'.repeat(33),null,1]){
    assert.throws(()=>check([a,{...b,loop:{...loop,group}}]),/循环组标识/)
  }
  assert.throws(()=>check([a]),/至少需要两个/)
  assert.throws(()=>check([a,{...b,loop:{...loop,interval_seconds:3}}]),/相同/)
  assert.throws(()=>check([a,card('m',['a']),{...b,depends_on:['m']}]),/相互依赖/)
  const other={...loop,group:'g2'}
  assert.throws(()=>check([a,{...card('c',['a']),loop:other},{...card('d'),loop:other},
    {...b,depends_on:['d']}]),/相互依赖/)
  assert.throws(()=>setLoopGroup([a,b],'g2',new Set(['b']),other),/其他循环组/)
})

test('上游循环驱动整个下游组，内部连线不会误标嵌套循环',()=>{
  const cards=[card('a'),card('b',['a']),card('c'),card('d',['c'])]
  const group=setLoopGroup(cards,'mail',new Set(['b','c']),{count:1,interval_seconds:2})
  assert.equal(loopScope(group).repeated.size,0)
  group[0].loop={count:2,interval_seconds:10}
  assert.deepEqual(loopScope(group).followers,new Set(['b','c','d']))
  assert.deepEqual(loopScope(group).repeated,new Set(['a','b','c','d']))
})
