import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {compose} from '../llm.cjs'

const schema={type:'object',required:['text'],properties:{text:{type:'string',description:'本机字段名称',default:'业务数据-7890'}},additionalProperties:false}
const metadata={name:'整理文本',description:'整理用户提供的中英文文本',scenarios:['文本排版']}
const step={...metadata,code:'def execute(inputs, context):\n    return {"text":inputs["text"].strip()}',input_schema:schema,output_schema:schema}
const local={uuid:'78f90ea3-96eb-4c08-86ae-07af460e6cc9',version:'1.2.3',kind:'step',...step,name:'内部客户姓名',description:'整理生产文本，见 /Users/test/private.csv',tags:['内部机密']}
async function setup(t,kind='step'){
  const calls=[],checked=[]
  let answer
  const server=createServer(async (req,res)=>{
    let raw=''
    for await(const chunk of req)raw+=chunk
    calls.push({url:req.url,key:req.headers.authorization,raw})
    if(answer==='redirect'){res.writeHead(302,{Location:'/redirect'});res.end();return}
    if(answer==='httpError'){res.writeHead(403);res.end('私有的错误正文');return}
    res.writeHead(200,{'content-type':'application/json'})
    res.end(JSON.stringify({choices:[{message:{content:typeof answer==='string'?answer:JSON.stringify(answer)}}]}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const env={WF_LLM_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1',WF_LLM_API_KEY:'test-only-key-123',WF_LLM_MODEL:'local-model'}
  const run=(action,options={})=>compose({kind,action,turns:['整理文本'],...options},async payload=>{
    if(payload.action==='llmCandidates'){
      assert.equal(payload.kind,kind==='workflow'?'step':'workflow')
      return [{...local,kind:payload.kind},{...local,origin:'imported'},{...local,status:'disabled'}]
    }
    assert.equal(payload.action,'validate')
    checked.push(payload.spec)
    if(payload.spec.code==='invalid')throw Error('入口无效')
    return {valid:true}
  },()=>true,env)
  const {digest}=await run('llmPreview')
  const send=(value,options={})=>{
    answer=value
    return run('llmGenerate',{digest,consent:true,...options})
  }
  return {send,run,calls,checked,digest,env,reply:v=>{answer=v}}
}

test('未配置、非授权外部地址、路径、密钥和代码均不能发往模型',async()=>{
  const req={kind:'step',action:'llmPreview',turns:['测试需求']}
  const invoke=(env,turns=req.turns)=>compose({...req,turns},null,()=>true,env)
  await assert.rejects(invoke({}),/尚未配置/)
  for(const url of ['https://external.invalid/v1','http://allowed.invalid/v1','http://user:pw@localhost/v1','https://allowed.invalid/v1?token=hidden']){
    await assert.rejects(invoke({WF_LLM_BASE_URL:url,WF_LLM_ALLOWED_HOSTS:'allowed.invalid'}),/模型地址/)
  }
  const allowed={WF_LLM_BASE_URL:'https://allowed.invalid/v1',WF_LLM_ALLOWED_HOSTS:'allowed.invalid',WF_LLM_API_KEY:'test-secret'}
  const p=await invoke(allowed)
  assert.equal(p.settings.model,'DeepSeek-V4.1-Flash')
  assert(!JSON.stringify(p).includes('test-secret'))
  for(const prompt of ['整理 /Users/user/客户.xlsx','使用 test-secret','password=secret','def execute(inputs,context):','import pandas']){
    await assert.rejects(invoke(allowed,[prompt]),/仅描述任务/)
  }
})
test('调用兼容接口前核对授权内容，生成和校验均不写库、不执行脚本',async t=>{
  const {send,run,calls,checked,digest}=await setup(t)
  await assert.rejects(send(step,{consent:false}),/确认/)
  await assert.rejects(send(step,{turns:['另一需求']}),/发生变化/)
  assert.equal(calls.length,0)
  const {value}=await send(step,{endpoint:'https://external.invalid',body:{token:'not-used'}})
  assert.equal(calls[0].url,'/v1/chat/completions')
  assert.equal(calls[0].key,'Bearer test-only-key-123')
  assert(!calls[0].raw.includes('not-used'))
  assert.equal(JSON.parse(calls[0].raw).model,'local-model')
  assert.equal(checked[0].confirm_required,true)
  assert.equal(checked[0].max_retries,0)
  assert.equal(value.code,step.code)
  await run('llmValidate',{digest,value})
  assert.equal(calls.length,1)
  await assert.rejects(send({...step,confirm_required:false}),/未声明/)
  await assert.rejects(send({...step,code:'invalid'}),/入口无效/)
  await assert.rejects(send({...step,owner:'fake'}),/未声明/)
})
test('本地筛选和匿名端口映射冻结精确版本，不传目录、脚本、默认值或身份',async t=>{
  const {send,calls}=await setup(t,'workflow')
  const nodes=[{resource:'r1'},{resource:'r1',bindings:{i1:{node:1,field:'o1'}}}]
  const {value}=await send({...metadata,nodes})
  const posted=JSON.parse(calls[0].raw)
  const {candidates}=JSON.parse(posted.messages[1].content)
  assert.equal(candidates.length,1)
  for(const term of ['本机字段名称','业务数据','private.csv','内部客户姓名','内部机密',local.uuid,local.version,'def execute','test-only-key-123'])assert(!calls[0].raw.includes(term))
  assert.equal(value.nodes[0].uuid,local.uuid)
  assert.equal(value.nodes[1].version,local.version)
  assert.deepEqual(value.nodes[1].bindings.text,{source:'node',node:'n1',path:'/text'})
  await assert.rejects(send({...metadata,nodes:[{resource:'r2'}]}),/候选列表/)
  await assert.rejects(send({...metadata,nodes:[nodes[0],{resource:'r1',depends_on:[]}]}),/流程需要/)
  await assert.rejects(send({...metadata,nodes:[nodes[0],{resource:'r1',bindings:{i1:{source:'constant',value:'x'}}}]}),/未声明/)
})
test('助手可并行后汇合，缺参可澄清，失败回复和重定向不透传',async t=>{
  const {send}=await setup(t,'assistant')
  const nodes=[[],[],[1,2]].map(depends_on=>({resource:'r1',depends_on}))
  const {value}=await send({...metadata,nodes})
  assert.deepEqual(value.nodes[2].depends_on,['n1','n2'])
  assert.notEqual(value.nodes[0].y,value.nodes[1].y)
  assert.deepEqual(await send({question:'需要哪种格式？'}),{question:'需要哪种格式？'})
  await assert.rejects(send({...metadata,nodes:[{resource:'r1',depends_on:[1]}]}),/环路/)
  await assert.rejects(send('redirect'),/无法连接/)
  await assert.rejects(send('httpError'),e=>e.message.includes('403')&&!e.message.includes('私有'))
})

test('只加载对应类别的管理员提示词，提示词更新后原预览失效',async()=>{
  const env={WF_LLM_BASE_URL:'http://127.0.0.1:9/v1'}
  const call=(req,content)=>compose({kind:'step',turns:['整理文本'],...req},null,()=>true,env,async()=>[
    {kind:'step',content},{kind:'workflow',content:'不应出现的指令'}
  ])
  const {body,digest}=await call({action:'llmPreview'},'说明适用场景')
  assert(body.messages[0].content.includes('说明适用场景'))
  assert(!body.messages[0].content.includes('不应出现的指令'))
  await assert.rejects(call({action:'llmGenerate',digest,consent:true},'修订后的指令'),/发生变化/)
  await assert.rejects(call({action:'llmPreview'},'token=secret'),/仅描述任务/)
})

test('连接测试只用配置与固定短消息，服务错误和回复不泄漏密钥',async t=>{
  const {calls,reply,env}=await setup(t)
  const forbidden=()=>assert.fail('测试不应访问候选或管理端提示词')
  const invoke=()=>compose({action:'llmTest',turns:['本机业务数据'],messages:[{content:'伪造'}]},forbidden,()=>true,env,forbidden)
  reply('OK')
  assert.deepEqual(await invoke(),{connected:true})
  assert.equal(calls.length,1)
  assert.equal(calls[0].url,'/v1/chat/completions')
  assert.equal(calls[0].key,'Bearer '+env.WF_LLM_API_KEY)
  assert.deepEqual(JSON.parse(calls[0].raw),{
    model:'local-model',stream:false,max_tokens:8,messages:[{role:'user',content:'请只回复 OK。'}]
  })
  reply('未按要求答复')
  await assert.rejects(invoke(),/未按要求回复/)
  reply(env.WF_LLM_API_KEY)
  await assert.rejects(invoke(),e=>!e.message.includes(env.WF_LLM_API_KEY)&&/回复格式异常/.test(e.message))
  reply('httpError')
  await assert.rejects(invoke(),e=>e.message.includes('403')&&!e.message.includes('错误正文'))
  await assert.rejects(compose({action:'llmTest'},forbidden,()=>false,env),/会话已结束/)
  assert.equal(calls.length,4)
})
