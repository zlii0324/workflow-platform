// Run after npm --prefix client run build with Chrome and playwright-core installed.
// Exercise the real IPC handlers and a disposable standalone server. Electron's
// native dialogs, browser window and OS key store are simulated by default.
// --electron runs a smoke test in the real app with its own data directory.
const {chromium}=require('playwright-core'), fs=require('node:fs'), path=require('node:path')
const {spawn}=require('node:child_process')
const {EventEmitter,once}=require('node:events')
const {createInterface}=require('node:readline')
const {createRequire}=require('node:module')
const vm=require('node:vm'),assert=require('node:assert/strict')
const native=process.argv.includes('--electron')
const root=process.cwd(),client=path.join(root,'client')
const area=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'workflow-desktop-'))
const py=process.env.WF_TEST_PYTHON||path.join(root,'.venv',process.platform==='win32'?'Scripts/python.exe':'bin/python')
const password=require('node:crypto').randomUUID()
const shots=process.env.WF_TEST_SCREENSHOTS
if(shots)fs.mkdirSync(shots,{recursive:true})
for(const key of Object.keys(process.env))if(key.startsWith('WF_'))delete process.env[key]
const load=createRequire(path.join(client,'main.cjs'))
const env={WF_CONFIG:area+'/device.env',WF_PYTHON:py,USERPROFILE:area,LOCALAPPDATA:area,WF_CLIENT_HOME:area+'/client'}
fs.mkdirSync(area+'/.config/opencode',{recursive:true})
fs.writeFileSync(area+'/.config/opencode/opencode.json',JSON.stringify({provider:{a:{options:{apiKey:'private-fixture-key',baseURL:'http://127.0.0.1:8123/v1'}},b:{options:{apiKey:'wrong',baseURL:'https://wrong.test'}}}}))
Object.assign(process.env,env)
const server=spawn(py,['-E','-s','-B','-c',`
import os
from waitress import create_server
from server.app import create_app
app=create_app(home=os.environ['WF_SERVER_HOME'],password=os.environ['TEST_PASSWORD'],standalone=True)
server=create_server(app,host='127.0.0.1',port=0)
print(server.effective_port,flush=True)
server.run()`],{env:{...process.env,TEST_PASSWORD:password,PYTHON_DOTENV_DISABLED:'1',WF_SERVER_HOME:area+'/server'}})
server.stderr.pipe(process.stderr)
let browser,page,window,handler,ready,encrypt=true,errors=[],calls=[],agreements=[],vault=[]
const electron={
  app:{isPackaged:false,getPath:()=>area,on(){},once(){},whenReady:()=>({then(cb){return ready=cb()}})},
  BrowserWindow:class extends EventEmitter{
    constructor(){super();window=this}
    webContents={on(){},setWindowOpenHandler(){},send(channel,data){
      if(['wf:model-progress','wf:mcp-review','wf:mcp-refresh','wf:residents','wf:cli-progress'].includes(channel))
        void page.evaluate(([event,detail])=>window.dispatchEvent(new CustomEvent(event,{detail})),
          [channel,data]).catch(e=>errors.push(e.message))
    }}
    loadFile(file){this.webContents.mainFrame={url:require('node:url').pathToFileURL(file).href}}
    isDestroyed(){return false}
    isMinimized(){return false}
    show(){}
    focus(){}
  },
  ipcMain:{handle(_channel,cb){handler=cb}},
  shell:{},
  session:{defaultSession:{setPermissionRequestHandler(){}}},
  safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>{if(!encrypt)throw Error();return Buffer.from(String(vault.push(s)-1))},decryptString:v=>vault[+v.toString()]},
  dialog:{showMessageBox:async(_,o)=>{
    if(o.title==='启动长期运行助手')assert.deepEqual([...o.buttons],['取消','确认启动'])
    agreements.push(o.title)
    return {response:1}
  },showErrorBox:console.error,
    showOpenDialog:async(_,o)=>({filePaths:[path.join(area,o.title==='选择可信的 OpenCode 程序'?'opencode':'custom')]}),showSaveDialog:async()=>({filePath:path.join(area,'different.xlsx')})}
}
const btn=(name,scope=page)=>scope.getByRole('button',{name,exact:true})
const shot=name=>shots?page.screenshot({path:path.join(shots,name+'.png'),animations:'disabled'}):Promise.resolve()
const confirm=()=>page.locator('.action-confirm .primary').click()
const login=async()=>{
  await page.locator('input[name=login]').fill('admin')
  await page.locator('input[name=password]').fill(password)
  await btn('登录').click()
  await page.locator('nav').waitFor()
}
const kinds=['步骤','流程','助手']
async function checkNavigation(populated=[]){
  for(const kind of [...kinds,null]){
    const title=kind?kind+'库':'全部资源'
    const nav=page.locator('nav').getByTitle(title,{exact:true})
    await nav.click()
    await page.locator('aside header').getByRole('heading',{name:title,exact:true}).waitFor()
    assert.equal(await nav.getAttribute('aria-current'),'page')
    const hasItems=kind?populated.includes(kind):populated.length>0
    await page.locator(hasItems?'main .detail':'main .empty h2').waitFor()
    if(kind)await shot((hasItems?'library-':'empty-')+kinds.indexOf(kind))
    const expected=kind?['新增'+kind]:kinds
    const actions=page.locator('aside .create button')
    assert.deepEqual(await actions.allInnerTexts(),expected,title+'的新增按钮文案')
    assert.equal(await page.getByRole('button',{name:/^(新增|新建)(步骤|流程|助手)$/}).count(),
      expected.length,title+'不应有多余的新增入口')
    for(const name of kind?[kind]:kinds){
      const action=btn('新增'+name,page.locator('aside .create'))
      assert(await action.isVisible()&&await action.isEnabled(),title+'应能新增'+name)
    }
  }
}
// Use a synthetic gateway only. Keep real HTTP traffic on the disposable
// workflow server and run the rest of the revision pipeline unmodified.
const realFetch=globalThis.fetch
let original,modelCalls=0,creatingAssistant=false,slowReply=false,platformPrompt=''
function assistantProposal(){
  const metadata={description:'把输入的项目代号统一为大写。',scenarios:['整理项目代号']}
  const schema={type:'object',properties:{text:{type:'string',description:'项目代号'}},required:['text'],additionalProperties:false}
  const step={...metadata,name:'代号转大写',input_schema:schema,output_schema:schema,
    code:'def execute(inputs, context):\n    return {"text": inputs["text"].upper()}'}
  const workflow={...metadata,name:'代号处理流程',nodes:[{step}]}
  return {...metadata,name:'项目代号助手',nodes:[{workflow,depends_on:[]}]}
}
function stubGateway(serverUrl){
  globalThis.fetch=async (target,options)=>{
    if(target.startsWith(serverUrl+'/api/'))return realFetch(target,options)
    assert.equal(target,'http://127.0.0.1:8123/v1/chat/completions')
    assert(original||creatingAssistant||platformPrompt)
    modelCalls++
    const body=JSON.parse(options.body)
    const wire=JSON.parse(body.messages[1].content)
    if(platformPrompt){
      assert.deepEqual(wire,[platformPrompt])
      const suggestion={reply:'请选择助手版本并核对输入。',action:'run',query:'报表标题助手'}
      return Response.json({choices:[{message:{content:JSON.stringify(suggestion)}}]})
    }
    if(creatingAssistant){
      const proposal=assistantProposal(),step=proposal.nodes[0].workflow.nodes[0].step
      if(wire.contract){
        assert.deepEqual(Object.keys(wire).sort(),['contract','instructions'])
        assert.equal(wire.contract.name,step.name)
        assert(!wire.contract.code)
        const implementation={code:step.code,dependencies:[],capabilities:[],platforms:['windows','macos'],timeout_seconds:30}
        return Response.json({choices:[{message:{content:JSON.stringify(implementation)}}]})
      }
      assert.deepEqual(wire.candidates,[])
      assert.deepEqual(wire.stepCandidates,[])
      assert(!wire.original)
      if(slowReply)return new Promise((_,reject)=>{
        options.signal.throwIfAborted()
        options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true})
      })
      delete step.code
      return Response.json({choices:[{message:{content:JSON.stringify(proposal)}}]})
    }
    assert(!body.messages[1].content.includes(original.uuid))
    const proposal={name:'模型建议名称',description:'按新的要求处理标题文本。',scenarios:['核对标题格式']}
    if(original.kind==='step'){
      assert.equal(wire.original.code,original.code)
      Object.assign(proposal,{
        code:original.code.replace('.split())','.split()).lower()'),
        input_schema:original.input_schema,output_schema:original.output_schema
      })
    }else{
      assert.equal(wire.original.nodes.length,original.nodes.length)
      proposal.nodes=wire.original.nodes
    }
    return Response.json({choices:[{message:{content:JSON.stringify(proposal)}}]})
  }
}
async function readLocal(request){
  const result=await page.evaluate(req=>window.workflow.request(req),request)
  assert.equal(result.ok,true,result.error)
  return result.data
}
async function checkCreationPreviews(){
  const count=modelCalls
  for(const [kind,trigger,maxCalls] of [['步骤','AI 生成步骤',2],['流程','AI 编排',13]]){
    await page.locator('nav').getByTitle(kind+'库',{exact:true}).click()
    await btn('新增'+kind).click()
    const header=page.locator('.editor > header')
    await btn(trigger,header).click()
    const dialog=page.getByRole('dialog',{name:'AI 辅助创建'+kind,exact:true})
    assert(await dialog.getByRole('radio',{name:'渐进式生成'}).isChecked())
    await dialog.getByLabel('描述你希望完成的任务').fill('将标题中的英文转成大写。')
    await btn('预览发送内容',dialog).click()
    await dialog.getByText('渐进式生成 · 本轮最多计费 '+maxCalls+' 次',{exact:true}).waitFor()
    await dialog.locator('details summary').filter({hasText:'后续实现规则'}).click()
    assert.match(await dialog.locator('details pre').last().innerText(),/code/)
    await btn('关闭',dialog).click()
    await confirm()
    await dialog.waitFor({state:'detached'})
    await btn('返回',header).click()
  }
  assert.equal(modelCalls,count)
}
async function checkEmptyAssistant(){
  const proposal=assistantProposal(),flow=proposal.nodes[0].workflow,step=flow.nodes[0].step
  const title=page.locator('nav').getByTitle('助手库',{exact:true})
  const header=page.locator('.editor > header')
  const dialog=page.getByRole('dialog',{name:'AI 辅助创建助手',exact:true})
  const count=modelCalls
  assert.deepEqual(await readLocal({action:'list'}),[])
  await title.click()
  await btn('新增助手').click()
  await btn('AI 编排',header).click()
  const prompt=dialog.getByLabel('描述你希望完成的任务')
  const staged=dialog.getByRole('radio',{name:'渐进式生成'})
  const single=dialog.getByRole('radio',{name:'单次生成'})
  const consent=dialog.getByRole('checkbox',{name:/已检查发送内容/})
  const retry=dialog.getByRole('checkbox',{name:/允许格式或校验失败/})
  assert(await staged.isChecked())
  await shot('assistant-mode')
  await single.check()
  await prompt.fill('输入项目代号，将英文字母转成大写后返回。')
  await prompt.press('Enter')
  assert(await retry.isChecked())
  await consent.check()
  await btn('返回修改',dialog).click()
  await staged.check()
  await btn('预览发送内容',dialog).click()
  await dialog.getByText('确认发送范围',{exact:true}).waitFor()
  await dialog.getByText(/本轮最多计费 13 次/).waitFor()
  assert.equal(await retry.count(),0)
  assert.equal(await consent.isChecked(),false)
  await dialog.getByText(/未找到可用的本机流程/).waitFor()
  await dialog.getByText(/每次请求最多等待 45 分钟/).waitFor()
  assert.equal(modelCalls,count)
  await consent.check()
  await shot('assistant-plan')
  creatingAssistant=true
  try{
    slowReply=true
    await btn('发送并生成',dialog).click()
    await page.locator('.action-confirm').getByText(/最多计费 13 次/).waitFor()
    await confirm()
    await dialog.getByRole('status').filter({hasText:'规划方案 · 已调用 1/13 次'}).waitFor()
    await shot('assistant-progress')
    for(let n=0;n<100&&modelCalls===count;n++)await new Promise(resolve=>setTimeout(resolve,30))
    assert.equal(modelCalls,count+1)
    await btn('停止等待',dialog).click()
    await confirm()
    await dialog.getByText(/已停止等待模型回复/).waitFor()
    assert.equal(modelCalls,count+1)
    assert.equal(await consent.isChecked(),false)
    assert.deepEqual(await readLocal({action:'list'}),[])
    slowReply=false
    await consent.check()
    await btn('发送并生成',dialog).click()
    await confirm()
    await dialog.getByText('方案预览',{exact:true}).waitFor()
  }finally{creatingAssistant=false}
  assert.equal(modelCalls,count+3)
  await dialog.getByText(/渐进式生成完成 · 调用模型 2 次.*新增 1 个流程.*新增 1 个步骤/).waitFor()
  await dialog.locator('.generated-resources > details > summary').click()
  await dialog.locator('.generated-resources li').filter({hasText:step.name}).waitFor()
  await dialog.locator('.generated-steps summary').click()
  assert.equal(await dialog.locator('.generated-steps pre.dark').innerText(),step.code)
  await shot('assistant-generated')
  // The next turn's mode must not invalidate the previous proposal's approval digest.
  await single.check()
  await dialog.getByRole('checkbox',{name:/已审阅/}).check()
  await btn('校验并应用到草稿',dialog).click()
  await confirm()
  await dialog.waitFor({state:'detached'})
  const card=page.locator('.flow-card strong').filter({hasText:flow.name})
  await card.waitFor()
  await header.getByText('草稿已保存到本机',{exact:true}).waitFor()
  const {document}=await readLocal({action:'draftGet',kind:'assistant'})
  assert.equal(document.generatedSteps.length,1)
  assert.equal(document.generatedWorkflows.length,1)
  assert.equal(document.graph[0].uuid,document.generatedWorkflows[0].uuid)
  assert.equal(document.generatedWorkflows[0].nodes[0].uuid,document.generatedSteps[0].uuid)
  assert.deepEqual(await readLocal({action:'list'}),[])
  await btn('返回',header).click()
  await btn('新增助手').click()
  await header.getByText('已恢复本机草稿',{exact:true}).waitFor()
  await card.waitFor()
  await btn('调试',header).click()
  const run=page.locator('.run-dialog')
  await run.getByLabel('执行范围').selectOption('only')
  await run.getByText(/代号处理流程 输入/).waitFor()
  await btn('关闭',run.locator('footer')).click()
  assert(!calls.includes('run'),'仅预览调试参数，不运行脚本')
  await btn('保存版本',header).click()
  await page.locator('.action-confirm').getByText(/1 个新流程.*1 个新步骤/).waitFor()
  await confirm()
  await page.locator('main .detail').getByRole('heading',{name:proposal.name,exact:true}).waitFor()
  assert.equal(await title.getAttribute('aria-current'),'page')
  const versions=await readLocal({action:'list'})
  assert.equal(versions.length,3)
  for(const [kind,resource] of [['assistant',proposal],['workflow',flow],['step',step]]){
    const row=versions.find(v=>v.kind===kind)
    assert.equal(row.name,resource.name)
    assert.equal(row.origin,'generated')
    assert.equal(row.version,'1.0.0')
    const saved=await readLocal({action:'get',uuid:row.uuid,version:row.version})
    if(kind==='step'){
      assert.equal(saved.confirm_required,true)
      assert.equal(saved.code,step.code)
    }else{
      const child=versions.find(v=>v.kind===(kind==='assistant'?'workflow':'step'))
      assert.equal(saved.nodes[0].uuid,child.uuid)
      assert.equal(saved.nodes[0].version,child.version)
    }
  }
  assert.equal(await readLocal({action:'draftGet',kind:'assistant'}),null)
  assert.equal(modelCalls,count+3)
  await checkNavigation(kinds)
  console.log('Desktop empty assistant creation, nested preview, restored draft, debug inputs and version links passed')
}
async function checkRevisions(){
  for(const [kind,name] of [['步骤','整理空格'],['流程','标题标准化'],['助手','报表标题助手']]){
    await page.locator('nav').getByTitle(kind+'库',{exact:true}).click()
    await page.locator('aside .list').getByText(name,{exact:true}).click()
    const detail=page.locator('main .detail')
    await detail.getByRole('heading',{name,exact:true}).waitFor()
    await btn('修订版本',detail).click()
    const header=page.locator('.editor > header')
    await header.getByRole('heading',{name:'修订'+kind,exact:true}).waitFor()
    await btn('AI 修订',header).click()
    const title='AI 辅助修订'+kind
    const dialog=page.getByRole('dialog',{name:title,exact:true})
    await dialog.getByRole('heading',{name:title,exact:true}).waitFor()
    await btn('关闭',dialog).click()
    await dialog.waitFor({state:'detached'})
    await btn('返回',header).click()
    await detail.getByRole('heading',{name,exact:true}).waitFor()
    const versions=await readLocal({action:'list'})
    const row=versions.find(v=>v.name===name&&v.version==='1.0.0')
    const get=version=>readLocal({action:'get',uuid:row.uuid,version})
    original=await get('1.0.0')
    await btn('修订版本',detail).click()
    await btn('AI 修订',header).click()
    const prompt=dialog.getByLabel('希望如何修改原版？')
    await prompt.waitFor()
    assert.equal(await dialog.getByRole('radiogroup',{name:'生成方式'}).count(),0)
    if(kind==='步骤'){
      await shot('step-revision')
      const source=dialog.getByRole('checkbox',{name:/附带原版 Python/})
      assert.equal(await source.isChecked(),false)
      await source.check()
    }
    const count=modelCalls
    await prompt.fill(kind==='步骤'?'保留合并空格的逻辑，将结果改为小写。':'调整功能描述，保留原有节点和映射。')
    await prompt.press('Enter')
    await dialog.getByText('确认发送范围',{exact:true}).waitFor()
    assert.equal(modelCalls,count)
    await dialog.getByRole('checkbox',{name:/已检查发送内容/}).check()
    await btn('发送并生成',dialog).click()
    await confirm()
    await dialog.getByText('修订预览',{exact:true}).waitFor()
    assert.equal(modelCalls,count+1)
    assert.equal(await dialog.locator('input[name=name]').inputValue(),name)
    await dialog.getByRole('checkbox',{name:/已审阅/}).check()
    await btn('校验并应用到草稿',dialog).click()
    await confirm()
    await dialog.waitFor({state:'detached'})
    assert.equal((await readLocal({action:'list'})).length,versions.length)
    await btn('保存版本',header).click()
    await confirm()
    await detail.getByText('v1.0.1',{exact:true}).waitFor()
    assert.equal(await page.locator('nav button[aria-current=page]').getAttribute('title'),kind+'库')
    assert.deepEqual(await get('1.0.0'),original)
    const updated=await get('1.0.1')
    assert.equal(updated.uuid,original.uuid)
    assert.equal(updated.name,name)
    assert.equal(updated.category,original.category)
    assert.equal(updated.description,'按新的要求处理标题文本。')
    if(kind==='步骤')assert.match(updated.code,/lower\(\)/)
    else assert.deepEqual(updated.nodes.map(n=>[n.id,n.uuid,n.version,n.bindings,n.depends_on]),
      original.nodes.map(n=>[n.id,n.uuid,n.version,n.bindings,n.depends_on]))
    original=null
  }
}
async function checkOpenCode(){
  const count=modelCalls,initial=(await readLocal({action:'list'})).length
  const settings=page.getByRole('dialog',{name:'OpenCode 接入',exact:true})
  await btn('OpenCode 接入').click()
  await btn('启用本次会话',settings).click()
  await confirm()
  const snippet=settings.getByLabel('OpenCode MCP 配置')
  const v2=JSON.parse(await snippet.inputValue()).mcp.servers.workflowstudio
  await btn('OpenCode V1',settings).click()
  const v1=JSON.parse(await snippet.inputValue()).mcp.workflowstudio
  assert.deepEqual(v1.command,v2.command)
  assert(!JSON.stringify([v1,v2]).includes('fixture-key'))
  await shot('mcp-settings')
  await btn('关闭',settings).click()
  const [python,...args]=v1.command
  assert.equal(python,py)
  assert(args.at(-1).startsWith(area))
  const child=spawn(python,args,{cwd:area,windowsHide:true})
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  let id=0
  function send(method,params={}){
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n')
  }
  const invoke=(name,params={})=>send('tools/call',{name,arguments:params})
  async function reply(){
    let timer
    try{
      const {value}=await Promise.race([lines.next(),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('MCP 响应超时')),8000)
      })])
      assert(value&&!value.includes('fixture-key'))
      const message=JSON.parse(value)
      assert.equal(message.id,id)
      assert(!message.error,message.error?.message)
      return message.result
    }finally{clearTimeout(timer)}
  }
  const review=page.getByRole('alertdialog')
  async function decide(label,contains){
    await review.waitFor()
    await page.waitForFunction(()=>document.activeElement?.textContent==='拒绝')
    assert((await review.locator('pre').innerText()).includes(contains))
    if(label==='拒绝')await btn(label,review).click()
    else{
      assert(await btn(label,review).isDisabled())
      await review.getByRole('checkbox').check()
      await btn(label,review).click()
    }
    await review.getByRole('button',{name:label,exact:true}).waitFor({state:'detached'})
  }
  try{
    send('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'desktop-qa',version:'1'}})
    assert.equal((await reply()).protocolVersion,'2025-11-25')
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n')
    send('tools/list')
    assert.deepEqual((await reply()).tools.map(t=>t.name).sort(),
      ['create_assistant','create_step','create_workflow','describe_resource','list_resources','run_assistant'])
    invoke('list_resources')
    assert.equal((await reply()).structuredContent.total,initial)
    const definition=assistantProposal()
    definition.name='MCP 大写助手'
    const flow=definition.nodes[0].workflow
    flow.name='MCP 大写流程'
    Object.assign(flow.nodes[0],{depends_on:[],bindings:{}})
    Object.assign(flow.nodes[0].step,{name:'MCP 大写步骤',capabilities:[],dependencies:[],platforms:['windows','macos'],timeout_seconds:30})
    definition.nodes[0].bindings={}
    invoke('create_assistant',definition)
    await decide('拒绝','def execute')
    assert.equal((await reply()).structuredContent.code,'DECLINED')
    assert.equal((await readLocal({action:'list'})).length,initial)
    invoke('create_assistant',definition)
    await decide('保存到本机','MCP 大写步骤')
    const saved=(await reply()).structuredContent
    assert(saved.saved)
    assert.equal(saved.created.length,2)
    await page.locator('aside .list').getByText(definition.name,{exact:true}).waitFor()
    assert.equal((await readLocal({action:'list'})).length,initial+3)
    invoke('run_assistant',{resource:saved.ref,inputs:{text:'abc-123'}})
    await decide('确认运行','abc-123')
    await decide('发送结果','ABC-123')
    assert.deepEqual((await reply()).structuredContent.outputs,{text:'ABC-123'})
    await btn('OpenCode 接入').click()
    await btn('停用接入',settings).click()
    await confirm()
    await btn('启用本次会话',settings).waitFor()
    assert(!fs.existsSync(args.at(-1)))
    await btn('关闭',settings).click()
    assert.equal(modelCalls,count)
    console.log('OpenCode stdio, desktop approval, nested save, execution, result sharing and revoke passed')
  }finally{
    if(child.pid&&child.exitCode===null&&child.signalCode===null){
      const exited=once(child,'exit')
      child.stdin.end()
      const timeout=setTimeout(()=>child.kill(),3000)
      try{await exited}finally{clearTimeout(timeout)}
    }
  }
}
// Exercise the resident runner with a locally authored, bounded idle loop.
// No network connections, files or provider credentials are used by the step.
async function checkPlatform(){
  const count=modelCalls,trigger=btn('平台 AI')
  const dialog=page.getByRole('dialog',{name:'平台 AI',exact:true})
  await trigger.click()
  const text=dialog.locator('textarea')
  platformPrompt='帮我运行报表标题助手'
  await text.fill(platformPrompt)
  await text.press('Shift+Enter')
  assert.equal(await text.inputValue(),platformPrompt+'\n')
  await text.press('Enter')
  await page.locator('.action-confirm').getByText(/报表标题助手/).waitFor()
  assert.equal(modelCalls,count)
  await confirm()
  const thread=dialog.getByRole('log')
  await btn('运行助手',thread).waitFor()
  platformPrompt=''
  await shot('platform-ai')
  await btn('运行助手',thread).click()
  const selector=dialog.getByLabel('助手及版本 *')
  await selector.locator('option').filter({hasText:'v1.0.0'}).waitFor({state:'attached'})
  await selector.selectOption({label:'报表标题助手 · v1.0.0 · 本机'})
  await btn('填写运行参数',dialog).click()
  const run=page.locator('.run-dialog')
  await run.getByRole('textbox',{name:'text',exact:true}).fill('  hello   world ')
  await btn('继续确认',run).click()
  await run.getByText(/HELLO WORLD/).first().waitFor()
  await run.locator('footer button').first().click()
  await run.waitFor({state:'detached'})
  for(const kind of kinds){
    await btn('创建'+kind,dialog).click()
    await text.fill('将项目代号转换为大写')
    await btn('进入 AI 生成',dialog).click()
    const composer=page.getByRole('dialog',{name:'AI 辅助创建'+kind,exact:true})
    const prompt=composer.getByLabel('描述你希望完成的任务')
    await prompt.waitFor()
    assert.equal(await prompt.inputValue(),'将项目代号转换为大写')
    await btn('预览发送内容',composer).click()
    await composer.getByText('确认发送范围',{exact:true}).waitFor()
    await btn('关闭',composer).click()
    await confirm()
    await composer.waitFor({state:'detached'})
    await btn('返回',page.locator('.editor > header')).click()
    await trigger.click()
  }
  if(process.platform!=='win32'){
    fs.mkdirSync(area+'/custom',{recursive:true})
    fs.writeFileSync(area+'/opencode','#!/usr/bin/env node\n'+
      'if(process.argv.includes("--version"))console.log("2.7.0");else{'+
      'const fs=require("node:fs");fs.writeFileSync("received",fs.readFileSync(0));'+
      'console.log(JSON.stringify({type:"text",part:{text:"测试文件已写入"}}))}',{mode:0o700})
    await btn('OpenCode CLI',dialog).click()
    assert.equal(await text.inputValue(),'')
    await text.fill('仅写入测试文件')
    assert(await btn('核对并执行',dialog).isDisabled())
    await btn('选择程序',dialog).click()
    await btn('选择目录',dialog).click()
    await btn('核对并执行',dialog).click()
    assert(!fs.existsSync(area+'/custom/received'))
    await confirm()
    await dialog.getByText('测试文件已写入',{exact:true}).waitFor()
    assert.equal(fs.readFileSync(area+'/custom/received','utf8').trim(),'仅写入测试文件')
    await shot('platform-cli')
  }
  await btn('收起平台 AI').click()
  assert.equal(modelCalls,count+1)
  console.log('Platform AI typed routing, foreground execution, all generation handoffs and scoped CLI passed')
}
async function checkResident(){
  const count=modelCalls
  const version='1.0.0',text='temporary-resident-input'
  const schema={type:'object',additionalProperties:false,required:['text'],
    properties:{text:{type:'string',description:'测试代号'}}}
  const make=(kind,name)=>({kind,name,version,uuid:require('node:crypto').randomUUID(),
    description:'测试后台任务与前台助手同时运行。',scenarios:['本机隔离测试'],
    input_schema:schema,output_schema:schema})
  const listener={...make('step','测试监听步骤'),timeout_seconds:1,
    code:'def execute(inputs, context):\n    import time\n    assert context.get("long_running")\n    for _ in range(300):\n        time.sleep(0.1)\n    return {"text": inputs["text"]}\n'}
  const graph=(kind,name,child)=>({...make(kind,name),
    nodes:[{id:'n1',uuid:child.uuid,version,depends_on:[],bindings:{text:{source:'input',path:'/text'}}}],
    outputs:{text:{source:'node',node:'n1',path:'/text'}}})
  const flow=graph('workflow','测试监听流程',listener)
  const assistant=graph('assistant','长期运行测试助手',flow)
  const resource={uuid:assistant.uuid,version}
  for(const spec of [listener,flow,assistant])await readLocal({action:'save',spec})
  const foreground=(await readLocal({action:'list'})).find(r=>r.name==='报表标题助手'&&r.version===version)
  assert(foreground)
  await page.locator('aside').getByTitle('刷新',{exact:true}).click()
  await page.locator('aside .list').getByText(assistant.name,{exact:true}).waitFor()
  const nav=page.locator('nav').getByTitle('长期运行助手',{exact:true})
  const row=page.getByRole('row').filter({hasText:assistant.name})
  await nav.click()
  await btn('启动',row).click()
  const form=page.getByRole('dialog',{name:'启动长期运行助手'})
  assert.equal(await form.getByLabel(/监听步骤/).inputValue(),listener.uuid+'@'+version)
  await form.getByRole('textbox',{name:'text',exact:true}).fill(text)
  assert(await btn('继续确认',form).isDisabled())
  await form.getByRole('checkbox').check()
  const stopped=()=>page.waitForFunction(async uuid=>{
    const result=await window.workflow.request({action:'residentList'})
    return result.ok&&!result.data.some(j=>j.uuid===uuid&&!j.endedAt)
  },assistant.uuid,{polling:150})
  try{
    await btn('继续确认',form).click()
    await form.waitFor({state:'detached'})
    await row.getByText('运行中',{exact:true}).waitFor()
    // Measure from the listener event, not the assistant's preparation phase.
    await page.waitForFunction(async ({uuid,name})=>{
      const result=await window.workflow.request({action:'residentList'})
      const job=result.ok&&result.data.find(j=>j.uuid===uuid)
      const started=job?.events?.find(e=>e.name===name&&e.status==='running')
      return job?.status==='running'&&started&&Date.now()-started.at>=1600
    },{uuid:assistant.uuid,name:listener.name},{polling:150,timeout:12000})
    await shot('resident')
    await btn('详情',row).click()
    const detail=page.getByRole('dialog',{name:'长期运行详情'})
    await detail.getByText(/监听步骤.*测试监听步骤/).first().waitFor()
    assert(!(await detail.innerText()).includes(text))
    await btn('关闭详情',detail).click()
    await page.locator('nav').getByTitle('助手库',{exact:true}).click()
    assert.equal(await nav.locator('small').innerText(),'1')
    const result=await readLocal({action:'run',uuid:foreground.uuid,version,name:foreground.name,inputs:{text:'  hello   world  '}})
    assert.deepEqual(result,{result:'HELLO WORLD'})
    const live=await readLocal({action:'residentList'})
    assert.equal(live.find(j=>j.uuid===assistant.uuid).status,'running')
    assert(!JSON.stringify(live).includes(text))
    await nav.click()
    await btn('停止',row).click()
    await btn('确认停止').click()
    await stopped()
    await row.getByText('已停止',{exact:true}).waitFor()
    assert.equal(await nav.locator('small').innerText(),'0')
    assert.equal(modelCalls,count)
    console.log('Resident assistant exceeded its 1s step limit, isolated foreground run and UI stop passed')
  }finally{
    const remaining=await readLocal({action:'residentList'})
    if(remaining.some(j=>j.uuid===assistant.uuid&&!j.endedAt)){
      await readLocal({action:'residentStop',...resource})
      await stopped()
    }
  }
}
;(async()=>{
 const [data]=await Promise.race([
   once(server.stdout,'data'),
   once(server,'exit').then(()=>{throw Error('临时服务无法启动')})
 ])
 const url='http://127.0.0.1:'+data.toString().trim()
 fs.writeFileSync(env.WF_CONFIG,'# example\nWF_URL=\nWF_PUBLIC_KEY=\nWF_LLM_API_KEY=script-fixture-key\n')
 if(native){
   fs.writeFileSync(env.WF_CONFIG,'WF_URL='+url+'\n')
   const executablePath=load('electron')
   browser=await require('playwright-core')._electron.launch({
     executablePath,args:['--user-data-dir='+path.join(area,'profile'),client],timeout:15000
   })
   page=await browser.firstWindow()
   page.on('pageerror',e=>errors.push(e.message))
   page.setDefaultTimeout(7000)
   await page.getByText('登录至 '+url).waitFor()
   await btn('本机配置').click()
   assert.equal(await page.locator('#WF_URL').inputValue(),url)
   await btn('关闭本机配置').click()
   await login()
   await page.locator('.empty h2').waitFor()
   await checkNavigation()
   await btn('载入示例').click()
   await btn('Excel 订单汇总').click()
   await confirm()
   await btn('本机运行').waitFor()
   await btn('本机运行').click()
   await page.waitForFunction(()=>document.querySelector('.file-picker input')?.value.endsWith('.xlsx'))
   const destination=await page.locator('.file-picker input').first().inputValue()
   assert.equal(path.basename(path.dirname(destination)),'outputs')
   assert(destination.startsWith(env.WF_CLIENT_HOME))
   await page.locator('.run-dialog footer button').first().click()
   await checkNavigation(['步骤'])
   await btn('退出登录').click()
   await confirm()
   await btn('登录').waitFor()
   assert.deepEqual(errors,[])
   console.log('Electron preload, IPC, authentication, local library, output and logout passed')
   return
 }
 stubGateway(url)
 vm.runInNewContext(fs.readFileSync(client+'/main.cjs','utf8'),{__dirname:client,process,require:k=>k==='electron'?electron:load(k),console})
 await ready
 browser=await chromium.launch({headless:true,channel:'chrome'})
 page=await browser.newPage({viewport:{width:1280,height:720}})
 page.setDefaultTimeout(6000)
 page.on('pageerror',e=>errors.push(e.message))
 await page.exposeFunction('invoke',async req=>{
    calls.push(req.action)
    if(creatingAssistant&&req.action==='llmGenerate'){
      assert.equal(req.progressive,true)
      assert.equal(req.allowRetry,false)
    }
    // The revision smoke test may read model settings but must never spend quota.
    if((req.action==='llmGenerate'&&!original&&!creatingAssistant)||['llmTest','llmSettingsTest'].includes(req.action)){
      errors.push('禁止实际调用模型：'+req.action)
      return {ok:false,error:'测试禁止发送模型请求'}
    }
    const result=await handler({sender:window.webContents,senderFrame:window.webContents.mainFrame},req)
    if(!result.ok&&req.action!=='llmSettingsSave')console.log(req.action,result.error)
    assert(!JSON.stringify(result).includes('fixture-key'))
    return result
 })
 await page.addInitScript(()=>{
   const subscribe=eventName=>callback=>{
     const listener=event=>callback(event.detail)
     window.addEventListener(eventName,listener)
     return ()=>window.removeEventListener(eventName,listener)
   }
   window.workflow={
     request:req=>window.invoke(req),
     onModelProgress:subscribe('wf:model-progress'),
     onResidents:subscribe('wf:residents'),
     onCliProgress:subscribe('wf:cli-progress'),
     onMcpReview:subscribe('wf:mcp-review'),
     onMcpRefresh:subscribe('wf:mcp-refresh')
   }
 })
 await page.route('http://127.0.0.1:14890/**',route=>{
   const file=new URL(route.request().url()).pathname
   return route.fulfill({path:client+'/dist'+(file==='/'?'/index.html':file)})
 })
 await page.goto('http://127.0.0.1:14890/')
 await btn('登录').click()
 await page.getByText('请输入账号',{exact:true}).waitFor()
 assert.equal(await page.evaluate(()=>document.activeElement.name),'login')
 await page.locator('input[name=login]').fill('admin')
 await btn('登录').click()
 await page.getByText('请输入密码',{exact:true}).waitFor()
 assert.equal(await page.evaluate(()=>document.activeElement.name),'password')
 await shot('login')
 await btn('本机配置').click()
 await page.locator('#WF_URL').fill('http://foreign.test')
 await btn('保存并应用').click()
 await page.getByText('远程登录服务必须使用 HTTPS。').waitFor()
 await page.locator('#WF_URL').fill(url)
 await btn('保存并应用').click()
 await page.getByText('登录至 '+url).waitFor()
 await login()
 await page.locator('.empty h2').waitFor()
 await shot('empty')
 await checkNavigation()
 await btn('本机配置').click()
 assert.equal(await page.locator('#WF_LLM_TIMEOUT_SECONDS').getAttribute('placeholder'),'1800')
 await page.locator('#WF_LLM_TIMEOUT_SECONDS').fill('2700')
 await page.locator('#WF_PIP_INDEX_URL').fill('https://mirror.intra/simple')
 await btn('选择脚本输出目录').click()
 await shot('config')
 await btn('保存并应用').click()
 await page.getByText('本机配置已保存并生效').waitFor()
 assert(fs.readFileSync(env.WF_CONFIG,'utf8').includes("WF_LLM_TIMEOUT_SECONDS='2700'"))
 assert(fs.readFileSync(env.WF_CONFIG,'utf8').includes('WF_LLM_API_KEY=script-fixture-key'))
 await btn('AI 访问凭证管理').click()
 await btn('读取本机 OpenCode 配置').click()
 await page.getByText(/已读取首个/).waitFor()
 assert.equal(await page.locator('.ai-model input').inputValue(),'DeepSeek-V4.1-Flash')
 assert.equal(await page.locator('.ai-settings input[type=password]').inputValue(),'')
 await shot('ai')
 encrypt=false
 await btn('保存').click()
 await confirm()
 await page.getByText(/无法加密/).waitFor()
 encrypt=true
 await btn('保存').click()
 await confirm()
 await page.locator('.ai-settings').waitFor({state:'hidden'})
 await checkCreationPreviews()
 await checkEmptyAssistant()
 await btn('载入示例').click()
 await btn('Excel 订单汇总').click()
 await page.locator('.action-confirm button').first().click()
 await page.locator('.action-confirm').waitFor({state:'detached'})
 assert.equal(calls.filter(x=>x==='seed').length,0)
 await btn('Excel 订单汇总').click()
 await confirm()
 await page.locator('main .detail').getByRole('heading',{name:'生成 Excel 订单样表',exact:true}).waitFor()
 assert.equal(calls.filter(x=>x==='seed').length,1)
 if(shots)await page.locator('.status-note').waitFor({state:'hidden'})
 for(const width of [1280,1440,940]){
   await page.setViewportSize({width,height:width===1440?900:720})
   await shot('library'+width)
   const overflow=await page.evaluate(()=>['nav','nav .brand','aside','main','.detail','.app'].filter(s=>{
     const v=document.querySelector(s)
     return v.scrollWidth>v.clientWidth+1
   }))
   assert.deepEqual(overflow,[], '横向溢出 '+width+'px '+overflow.join(', '))
 }
 await btn('折叠导航').click()
 await shot('collapsed')
 await btn('展开导航').click()
 await page.setViewportSize({width:1280,height:720})
 await btn('本机运行').click()
 const output=page.locator('.file-picker input').first()
 await page.waitForFunction(()=>document.querySelector('.file-picker input')?.value.endsWith('.xlsx'))
 assert.equal(path.dirname(await output.inputValue()),path.join(area,'custom'))
 await btn('另存为').click()
 await page.waitForFunction(()=>document.querySelector('.file-picker input')?.value.endsWith('different.xlsx'))
 await page.locator('.run-dialog footer button').first().click()
 await page.locator('.action-confirm button').first().click()
 await page.locator('.action-confirm').waitFor({state:'detached'})
 assert((await output.inputValue()).endsWith('different.xlsx'))
 await page.keyboard.press('Escape')
 await confirm()
 await btn('新增流程').click()
 await page.locator('.palette button').first().waitFor()
 await shot('editor')
 await btn('返回').click()
 await btn('载入示例').click()
 await btn('报表标题助手').click()
 await confirm()
 await page.locator('main .detail').getByRole('heading',{name:'报表标题助手',exact:true}).waitFor()
 assert.equal(calls.filter(x=>x==='seed').length,2)
 await checkNavigation(kinds)
 await checkRevisions()
 await checkOpenCode()
 await checkPlatform()
 await checkResident()
 await btn('退出登录').click()
 await confirm()
 await btn('登录').waitFor()
 assert.deepEqual(errors,[])
 assert.deepEqual(agreements,['本机配置','本机配置','关键步骤确认','本机执行确认',
   ...(process.platform==='win32'?[]:['交给 OpenCode CLI']),'启动长期运行助手','关键步骤确认','本机执行确认'])
 console.log('Desktop login, settings, credentials, confirmation, layout, output, navigation, AI revision and logout passed')
})().catch(async e=>{console.log(errors,calls);console.error(e);if(page&&!page.isClosed())await shot('error');process.exitCode=1}).finally(async()=>{
  globalThis.fetch=realFetch
  await browser?.close()
  window?.emit('closed')
  if(server.pid&&server.exitCode===null&&server.signalCode===null){
    const stopped=once(server,'exit')
    server.kill()
    await stopped
  }
  fs.rmSync(area,{recursive:true,force:true,maxRetries:5})
})
