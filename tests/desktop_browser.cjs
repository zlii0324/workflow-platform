// Run after npm --prefix client run build with Chrome and playwright-core installed.
// Exercise the real IPC handlers and a disposable standalone server. Electron's
// native dialogs, browser window and OS key store are simulated by default.
// --electron runs a smoke test in the real app with its own data directory.
const {chromium}=require('playwright-core'), fs=require('node:fs'), path=require('node:path')
const {spawn}=require('node:child_process')
const {EventEmitter,once}=require('node:events')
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
const env={WF_CONFIG:area+'/device.env',WF_PYTHON:py,USERPROFILE:area,WF_CLIENT_HOME:area+'/client'}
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
    webContents={on(){},send(){},setWindowOpenHandler(){}}
    loadFile(file){this.webContents.mainFrame={url:require('node:url').pathToFileURL(file).href}}
    isDestroyed(){return false}
  },
  ipcMain:{handle(_channel,cb){handler=cb}},
  shell:{},
  session:{defaultSession:{setPermissionRequestHandler(){}}},
  safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>{if(!encrypt)throw Error();return Buffer.from(String(vault.push(s)-1))},decryptString:v=>vault[+v.toString()]},
  dialog:{showMessageBox:async(_,o)=>{agreements.push(o.title);return {response:1}},showErrorBox:console.error,
    showOpenDialog:async()=>({filePaths:[path.join(area,'custom')]}),showSaveDialog:async()=>({filePath:path.join(area,'different.xlsx')})}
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
let original,modelCalls=0,creatingAssistant=false,slowReply=false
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
    assert(original||creatingAssistant)
    modelCalls++
    const body=JSON.parse(options.body)
    const wire=JSON.parse(body.messages[1].content)
    if(creatingAssistant){
      assert.deepEqual(wire.candidates,[])
      assert.deepEqual(wire.stepCandidates,[])
      assert(!wire.original)
      if(slowReply)return new Promise((_,reject)=>{
        options.signal.throwIfAborted()
        options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true})
      })
      return Response.json({choices:[{message:{content:JSON.stringify(assistantProposal())}}]})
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
  await prompt.fill('输入项目代号，将英文字母转成大写后返回。')
  await prompt.press('Enter')
  await dialog.getByText('确认发送范围',{exact:true}).waitFor()
  await dialog.getByText(/未找到可用的本机流程/).waitFor()
  await dialog.getByText(/每次请求最多等待 45 分钟/).waitFor()
  assert.equal(modelCalls,count)
  await dialog.getByRole('checkbox',{name:/已检查发送内容/}).check()
  creatingAssistant=true
  try{
    slowReply=true
    await btn('发送并生成',dialog).click()
    await confirm()
    await btn('停止等待',dialog).waitFor()
    for(let n=0;n<100&&modelCalls===count;n++)await new Promise(resolve=>setTimeout(resolve,30))
    assert.equal(modelCalls,count+1)
    await btn('停止等待',dialog).click()
    await confirm()
    await dialog.getByText(/已停止等待模型回复/).waitFor()
    assert.equal(modelCalls,count+1)
    assert.equal(await dialog.getByRole('checkbox',{name:/已检查发送内容/}).isChecked(),false)
    assert.deepEqual(await readLocal({action:'list'}),[])
    slowReply=false
    await dialog.getByRole('checkbox',{name:/已检查发送内容/}).check()
    await btn('发送并生成',dialog).click()
    await confirm()
    await dialog.getByText('方案预览',{exact:true}).waitFor()
  }finally{creatingAssistant=false}
  assert.equal(modelCalls,count+2)
  await dialog.locator('.generated-resources > details > summary').click()
  await dialog.locator('.generated-resources li').filter({hasText:step.name}).waitFor()
  await dialog.locator('.generated-steps summary').click()
  assert.equal(await dialog.locator('.generated-steps pre.dark').innerText(),step.code)
  await shot('assistant-generated')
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
  assert.equal(modelCalls,count+2)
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
 await page.addInitScript(()=>{window.workflow={request:req=>window.invoke(req)}})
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
 await btn('退出登录').click()
 await confirm()
 await btn('登录').waitFor()
 assert.deepEqual(errors,[])
 assert.deepEqual(agreements,['本机配置','本机配置'])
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
