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
const chrome=process.env.WF_TEST_CHROME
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
let failUploadAt=0
const appEvents=new EventEmitter()
const electron={
  powerMonitor:new EventEmitter(),
  app:{isPackaged:false,getPath:()=>area,on(){},once:appEvents.once.bind(appEvents),whenReady:()=>({then(cb){return ready=cb()}})},
  BrowserWindow:class extends EventEmitter{
    constructor(options){super();window=this;this.icon=options.icon}
    webContents={on(){},setWindowOpenHandler(){},send(channel,data){
      if(['wf:progress','wf:model-progress','wf:mcp-review','wf:mcp-refresh','wf:residents','wf:cli-progress'].includes(channel))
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
const checkBackground=async(selector,expected)=>{
  const actual=await page.locator(selector).first().evaluate(el=>getComputedStyle(el).backgroundColor)
  assert.equal(actual,expected,selector)
}
const warmWhite='rgb(250, 249, 247)',white='rgb(255, 255, 255)'
const confirm=()=>page.locator('.action-confirm .primary').click()
const login=async()=>{
  await page.locator('input[name=login]').fill('admin')
  await page.locator('input[name=password]').fill(password)
  await btn('登录').click()
  await page.locator('nav').waitFor()
}
const kinds=['步骤','流程','助手']
async function checkWorkspaceOrder(){
  const order=['长期运行助手','助手库','流程库','步骤库']
  const positions=await page.locator('nav > button[title]').evaluateAll((buttons,labels)=>
    buttons.filter(b=>labels.includes(b.title)).map(b=>[b.title,b.getBoundingClientRect().top]),order)
  assert.deepEqual(positions.map(([title])=>title),order)
  assert(positions.every(([,top],i)=>!i||top>positions[i-1][1]))
}
async function checkNavigation(populated=[]){
  await checkWorkspaceOrder()
  assert.equal(await page.locator('nav [title="全部资源"]').count(),0)
  for(const kind of kinds){
    const title=kind+'库'
    const nav=page.locator('nav').getByTitle(title,{exact:true})
    await nav.click()
    await page.locator('aside header').getByRole('heading',{name:title,exact:true}).waitFor()
    assert.equal(await nav.getAttribute('aria-current'),'page')
    assert.equal(await btn('载入示例').count(),0)
    const hasItems=populated.includes(kind)
    await page.locator(hasItems?'main .detail':'main .empty h2').waitFor()
    await shot((hasItems?'library-':'empty-')+kinds.indexOf(kind))
    const actions=page.locator('aside .create button')
    assert.deepEqual(await actions.allInnerTexts(),['新增'+kind],title+'的新增按钮文案')
    assert.equal(await page.getByRole('button',{name:/^(新增|新建)(步骤|流程|助手)$/}).count(),1)
    assert(await actions.isVisible()&&await actions.isEnabled(),title+'应能新增'+kind)
  }
}

// Only the disposable test account gets these files and text-processing nodes.
// Exercise the same save and navigation paths as an ordinary local resource.
async function addTestData(kind){
  const schema=(name,extra={})=>({type:'object',properties:{[name]:{type:'string',description:'测试输入输出',...extra}},
    required:[name],additionalProperties:false})
  const make=(kind,name)=>({kind,name,version:'1.0.0',uuid:require('node:crypto').randomUUID(),
    category:'测试',description:'验证本地文件选择与文本处理。',scenarios:['桌面测试'],
    input_schema:schema('text'),output_schema:schema('result')})
  const save=spec=>readLocal({action:'save',spec})
  const open=async (title,name)=>{
    await page.locator('nav').getByTitle(title,{exact:true}).click()
    await page.locator('aside').getByTitle('刷新',{exact:true}).click()
    await page.locator('aside .list').getByText(name,{exact:true}).click()
    await page.locator('main .detail').getByRole('heading',{name,exact:true}).waitFor()
  }
  if(kind==='file'){
    const file=make('step','选择工作簿保存位置')
    file.input_schema=schema('destination',{format:'save-file',accept:['.xlsx']})
    file.code='def execute(inputs, context): return {"result": inputs["destination"]}'
    await save(file)
    return open('步骤库',file.name)
  }
  const trim=make('step','整理空格')
  trim.code='def execute(inputs, context): return {"result": " ".join(inputs["text"].split())}'
  const upper=make('step','英文转大写')
  upper.code='def execute(inputs, context): return {"result": inputs["text"].upper()}'
  const shape=(kind,name,children)=>({...make(kind,name),nodes:children.map(({uuid,version},i)=>({
    id:'n'+(i+1),uuid,version,depends_on:i?['n'+i]:[],
    bindings:{text:i?{source:'node',node:'n'+i,path:'/result'}:{source:'input',path:'/text'}}
  })),outputs:{result:{source:'node',node:'n'+children.length,path:'/result'}}})
  const flow=shape('workflow','标题标准化',[trim,upper])
  const bot=shape('assistant','报表标题助手',[flow])
  for(const spec of [trim,upper,flow,bot])await save(spec)
  await open('助手库',bot.name)
}
async function resizeBy(panel,change){
  const bar=page.locator('.resize-'+panel)
  await bar.scrollIntoViewIfNeeded()
  const box=await bar.boundingBox()
  const x=box.x+box.width/2,y=box.y+box.height/2
  const vertical=await bar.getAttribute('aria-orientation')==='vertical'
  const before=Number(await bar.getAttribute('aria-valuenow'))
  await page.mouse.move(x,y)
  await page.mouse.down()
  await page.mouse.move(x+(vertical?change:0),y+(vertical?0:change),{steps:8})
  await page.mouse.up()
  const current=Number(await bar.getAttribute('aria-valuenow'))
  assert.ok(Math.abs(current-before-change)<=1,panel+' size '+before+' -> '+current)
  return async()=>{
    await bar.dblclick()
    assert.ok(Math.abs(Number(await bar.getAttribute('aria-valuenow'))-before)<=1,panel+' reset')
  }
}
async function checkResize(preview){
  const graph=page.locator(preview?'.preview':'.editor .graph-shell')
  const area=graph.locator('.board-scroll')
  // Opening the editor first loads its draft asynchronously.
  await area.locator('.flow-card').first().waitFor()
  const cardPositions=()=>area.locator('.flow-card').evaluateAll(cards=>cards.map(c=>[c.offsetLeft,c.offsetTop]))
  const initial=await cardPositions()
  const width=(await area.boundingBox()).width
  const resetWidth=await resizeBy(preview?'library':'palette',48)
  assert.ok(Math.abs((await area.boundingBox()).width-width+48)<2)
  // Fit-to-width may change the natural preview height. Measure after layout.
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  const height=(await area.boundingBox()).height
  const resetHeight=await resizeBy(preview?'preview':'canvas',70)
  assert.ok(Math.abs((await area.boundingBox()).height-height-70)<2)
  await shot(preview?'resized-preview':'resized-canvas')
  await resetHeight()
  const bar=graph.locator('.resize-'+(preview?'preview':'canvas'))
  await bar.press('ArrowDown')
  assert.ok(Math.abs((await area.boundingBox()).height-height-16)<2)
  await bar.press('Enter')
  assert.ok(Math.abs((await area.boundingBox()).height-height)<2)
  await resetWidth()
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
  const range=graph.locator('.board-zoom button').nth(1)
  const zoom=parseInt(await range.innerText(),10)
  await area.hover()
  await page.keyboard.down('Control')
  try{await page.mouse.wheel(0,-120)}finally{await page.keyboard.up('Control')}
  await range.filter({hasText:(zoom+10)+'%'}).waitFor()
  await page.keyboard.down('Control')
  try{await page.mouse.wheel(0,120)}finally{await page.keyboard.up('Control')}
  await range.filter({hasText:zoom+'%'}).waitFor()
  assert.deepEqual(await cardPositions(),initial)

}
// Use a synthetic gateway only. Keep real HTTP traffic on the disposable
// workflow server and run the rest of the revision pipeline unmodified.
const realFetch=globalThis.fetch
let original,modelCalls=0,creatingAssistant=false,slowReply=false,platformPrompt=''
const titleRequest='帮我运行报表标题助手',titleQuestion='我应该在哪里填写标题？'
const titleAdvice='点击下方的 **运行助手**，选择「报表标题助手」，再填写要整理的标题。'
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
    if(platformPrompt){
      const followUp=platformPrompt===titleQuestion
      assert.deepEqual(body.messages.slice(1),followUp?[
        {role:'user',content:titleRequest},{role:'assistant',content:titleAdvice},{role:'user',content:titleQuestion}
      ]:[{role:'user',content:JSON.stringify([titleRequest])}])
      const reply=followUp?'点击 **填写运行参数**，在 `text` 输入框中填写报表标题。核对内容后再点击运行。':titleAdvice
      const suggestion={reply,action:'run',query:'报表标题助手'}
      return Response.json({choices:[{message:{content:JSON.stringify(suggestion)}}]})
    }
    const wire=JSON.parse(body.messages[1].content)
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
      proposal.nodes[0].loop={count:0,interval_seconds:10}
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
async function checkCategories(){
  const library=page.locator('aside'),editor=page.locator('.editor')
  const outlook='收件管理',ding='团队通知'
  const custom='财务对账'
  const select=library.getByLabel('资源分类')
  async function create(kind,name,category,child){
    await page.locator('nav').getByTitle(kind+'库',{exact:true}).click()
    await btn('新增'+kind,library).click()
    await editor.locator('input[name=name]').fill(name)
    await editor.locator('input[name=description]').fill('整理每日工作记录。')
    await editor.locator('textarea[name=scenes]').fill('日常办公')
    const field=editor.locator('input[name=category]')
    const suggestions=await editor.locator('#resource-categories option').evaluateAll(nodes=>nodes.map(n=>n.value))
    assert(!suggestions.some(label=>['与 Outlook 交互','与钉钉交互','通用','general'].includes(label)))
    if(!category){
      assert.equal(await field.inputValue(),'')
      assert(!await field.evaluate(el=>el.required))
      if(!await readLocal({action:'list'}).then(rows=>rows.length)){
        assert.deepEqual(suggestions,[])
        await shot('blank-category')
      }
    }else{
      if(child)assert(suggestions.includes(custom)&&suggestions.includes(category))
      await field.fill(category)
    }
    if(child){
      const palette=editor.locator('.palette')
      if(kind==='流程'){
        await palette.getByLabel('资源分类').selectOption(outlook)
        assert.equal(await palette.getByText('推送钉钉提醒',{exact:true}).count(),0)
      }
      await palette.getByText(child,{exact:true}).click()
      await editor.locator('.card-drag').filter({hasText:child}).waitFor()
    }
    await btn('保存',editor.locator('header').first()).click()
    await page.locator('.detail').getByText(name,{exact:true}).waitFor({timeout:15000})
    if(!category){
      assert.equal(await page.locator('.overview .category-badge').count(),0)
      assert.equal(await library.locator('.category-heading').filter({hasText:/通用|general/}).count(),0)
      return
    }
    assert.equal(await page.locator('.overview .category-badge').innerText(),category)
    await select.selectOption(category)
    await library.locator('.list').getByText(name,{exact:true}).waitFor()
  }
  const manager=page.getByRole('dialog',{name:'管理分类'})
  const confirmation=page.getByRole('alertdialog')
  const detail=page.locator('main .detail')
  async function manage(){
    await library.locator('.category-manage').click()
    await manager.waitFor()
  }
  async function openCard(kind,name){
    await btn(kind+'库').click()
    await library.locator('.list').getByText(name,{exact:true}).click()
    await detail.getByRole('heading',{name,exact:true}).waitFor()
  }
  async function removeCard(kind,name,blockedBy){
    await openCard(kind,name)
    await btn('删除',detail).click()
    await confirmation.getByText('删除'+kind+'「'+name+'」？',{exact:true}).waitFor()
    if(!blockedBy&&kind==='助手'){
      await shot('remove-card')
      await btn('取消',confirmation).click()
      await confirmation.waitFor({state:'detached'})
      assert.equal(await library.locator('.list').getByText(name,{exact:true}).count(),1)
      await btn('删除',detail).click()
    }
    await confirm()
    if(blockedBy){
      await page.locator('main [role=alert]').filter({hasText:blockedBy}).waitFor()
      assert.equal(await library.locator('.list').getByText(name,{exact:true}).count(),1)
    }else{
      await library.locator('.list').getByText(name,{exact:true}).waitFor({state:'detached',timeout:15000})
      assert(!(await readLocal({action:'list'})).some(row=>row.name===name))
    }
  }
  await create('步骤','去除空行','')
  await manage()
  await manager.locator('input').fill(' 季度复盘 ')
  await btn('新增分类',manager).click()
  await manager.waitFor({state:'detached',timeout:15000})
  assert.equal(await select.inputValue(),'季度复盘')
  await btn('流程库').click()
  await select.selectOption('季度复盘')
  await btn('新增流程',library).click()
  assert.equal(await editor.locator('input[name=category]').inputValue(),'季度复盘')
  await btn('返回',editor.locator('header').first()).click()
  await manage()
  await manager.locator('input').fill('季度复盘')
  await btn('新增分类',manager).click()
  await manager.getByText(/此分类已存在/).waitFor()
  await btn('关闭',manager).click()
  await manage()
  await btn('删除分类「季度复盘」',manager).click()
  await confirm()
  await manager.waitFor({state:'detached',timeout:15000})
  assert.equal(await select.locator('option[value="季度复盘"]').count(),0)
  await create('步骤','整理钉钉消息',ding)
  await create('步骤','推送钉钉提醒',ding)
  await create('步骤','核对明细',custom)
  await create('步骤','读取收件箱',outlook)
  await select.selectOption('')
  await shot('step-categories')
  const toggle=library.locator('.category-heading button').filter({hasText:ding})
  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-expanded'),'false')
  assert.equal(await library.locator('.list').getByText('推送钉钉提醒',{exact:true}).count(),0)
  assert.equal(await library.locator('.list').getByText('读取收件箱',{exact:true}).count(),1)
  await shot('category-folded')
  await toggle.click()
  assert.equal(await toggle.getAttribute('aria-expanded'),'true')
  assert.equal(await library.locator('.list').getByText('推送钉钉提醒',{exact:true}).count(),1)
  const currentGroup=library.locator('.category-heading button').filter({hasText:outlook})
  await currentGroup.click()
  assert(await btn('删除',detail).isDisabled())
  await currentGroup.click()
  assert(await btn('删除',detail).isEnabled())
  const search=library.getByLabel('搜索本地资源')
  await search.fill('核对明细')
  assert(await btn('删除',detail).isDisabled())
  await search.clear()
  await select.selectOption(ding)
  await page.locator('.overview .category-badge').getByText(ding,{exact:true}).waitFor()
  assert.equal(await library.locator('.list').getByText('读取收件箱',{exact:true}).count(),0)
  await btn('批量上传',library).click()
  const batch=page.getByRole('dialog',{name:'批量上传'})
  const selectAll=batch.getByLabel('全选当前列表')
  assert.equal(await batch.locator('.transfer-item').count(),2)
  await selectAll.check()
  await batch.locator('.transfer-item input').first().uncheck()
  assert(await selectAll.evaluate(el=>el.indeterminate))
  await selectAll.check()
  await shot('batch-select')
  await btn('检查所选资源',batch).click()
  const upload=page.getByRole('dialog',{name:'上传到服务器'})
  const consent=upload.getByLabel(/我已核对上传内容/)
  await consent.waitFor({timeout:15000})
  assert.deepEqual(await upload.locator('.transfer-category').allInnerTexts(),[ding,ding])
  assert(await btn('确认上传',upload).isDisabled())
  // The first version is committed. Simulate losing the connection before the second.
  failUploadAt=2
  await consent.check()
  await btn('确认上传',upload).click()
  await upload.getByRole('alert').filter({hasText:/已处理 1 \/ 2 项.*模拟连接中断/}).waitFor({timeout:20000})
  await btn('重新检查',upload).click()
  await consent.waitFor({timeout:15000})
  assert(!await consent.isChecked())
  assert.equal(await upload.locator('.transfer-badge.reuse').count(),1)
  assert.equal(await upload.locator('.transfer-badge.missing').count(),1)
  await consent.check()
  await btn('确认上传',upload).click()
  await page.getByText(/已上传 1 个版本，复用 1 个版本/).waitFor({timeout:20000})
  await btn('完成').click()
  await btn('新增步骤',library).click()
  assert.equal(await editor.locator('input[name=category]').inputValue(),ding)
  await btn('返回',editor.locator('header').first()).click()
  await create('流程','整理来信',outlook,'读取收件箱')
  await create('助手','邮件整理助手',outlook,'整理来信')
  await btn('上传到服务器').click()
  const all=upload.getByRole('checkbox',{name:'全选缺失依赖'})
  const checks=upload.locator('.transfer-items input[type=checkbox]')
  await all.waitFor({timeout:15000})
  assert.deepEqual(await upload.locator('.transfer-category').allInnerTexts(),[outlook,outlook,outlook])
  assert.equal(await checks.count(),3)
  assert(await checks.last().isChecked()&&await checks.last().isDisabled())
  await checks.first().check()
  assert(await all.evaluate(el=>el.indeterminate))
  await all.check()
  assert(await checks.nth(1).isChecked())
  assert(await btn('确认上传',upload).isDisabled())
  await consent.check()
  await all.uncheck()
  assert(!await consent.isChecked()&&await consent.isDisabled())
  assert(await checks.last().isChecked()&&!await checks.first().isChecked())
  await all.check()
  await shot('category-upload')
  await consent.check()
  await btn('确认上传',upload).click()
  await btn('前往共享库').click({timeout:15000})
  const sharedFilter=page.locator('.sharing-library').getByLabel('资源分类')
  await sharedFilter.selectOption(ding)
  assert.equal(await page.locator('.sharing-library article').count(),2)
  await sharedFilter.selectOption(outlook)
  assert.equal(await page.locator('.sharing-library article').count(),3)
  await shot('category-shared')
  await btn('助手库').click()
  await manage()
  await shot('category-manager')
  await btn('删除分类「'+outlook+'」',manager).click()
  await confirmation.getByText(/1 个步骤、1 个流程、1 个助手/).waitFor()
  await btn('取消',confirmation).click()
  await btn('删除分类「'+outlook+'」',manager).click()
  await confirm()
  await manager.waitFor({state:'detached',timeout:15000})
  await page.locator('main .detail').waitFor({timeout:15000})
  assert.equal(await select.locator('option[value="收件管理"]').count(),0)
  const kept=(await readLocal({action:'list'})).filter(r=>['邮件整理助手','整理来信','读取收件箱'].includes(r.name))
  assert.equal(kept.length,3)
  assert(kept.every(r=>r.category==='general'))
  await removeCard('步骤','读取收件箱','整理来信')
  await removeCard('流程','整理来信','邮件整理助手')
  await removeCard('助手','邮件整理助手')
  await removeCard('流程','整理来信')
  await removeCard('步骤','读取收件箱')
  await btn('共享库').click()
  await sharedFilter.selectOption(outlook)
  assert.equal(await page.locator('.sharing-library article').count(),3)
  await btn('助手库').click()
  console.log('Desktop category management, collapse, bulk upload and guarded local deletion passed')
}
async function checkSharedDownload(url){
  // Upload to the disposable server only. No local copy exists before the click.
  const post=async(path,body,token)=>{
    const response=await realFetch(url+'/api/'+path,{
      method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
      body:JSON.stringify(body)
    })
    assert(response.ok,path+' HTTP '+response.status)
    return response.json()
  }
  const {token}=await post('login',{login:'admin',password})
  const schema={type:'object',properties:{text:{type:'string',description:'标题文本'}},required:['text'],additionalProperties:false}
  const step={kind:'step',uuid:require('node:crypto').randomUUID(),version:'1.0.0',name:'清理标题空格',
    description:'去除标题首尾空格。',scenarios:['数据清理'],input_schema:schema,output_schema:schema,
    code:'def execute(inputs, context): return {"text": inputs["text"].strip()}'}
  const {ids}=await post('resources',{items:[step]},token)
  await post('resources/'+ids[0]+'/review',{approved:true},token)
  await post('logout',{},token)
  const temporary=path.join(area,'server','packages')
  fs.writeFileSync(temporary,'unavailable',{flag:'wx'})
  await btn('共享库').click()
  const card=page.getByRole('article',{name:step.name})
  await btn('下载到本地',card).click()
  await btn('确认下载').click()
  await page.locator('main .detail').getByRole('heading',{name:step.name,exact:true}).waitFor({timeout:15000})
  assert.equal(fs.readFileSync(temporary,'utf8'),'unavailable')
  assert.equal((await readLocal({action:'list'})).filter(row=>row.uuid===step.uuid).length,1)
  await shot('downloaded')
  await btn('删除',page.locator('main .detail')).click()
  await page.getByRole('alertdialog').getByText(/只移除本机下载/).waitFor()
  await confirm()
  await page.locator('aside .list').getByText(step.name,{exact:true}).waitFor({state:'detached',timeout:15000})
  assert(!(await readLocal({action:'list'})).some(row=>row.uuid===step.uuid))
  await btn('共享库').click()
  await btn('下载到本地',card).click()
  await btn('确认下载').click()
  await page.locator('main .detail').getByRole('heading',{name:step.name,exact:true}).waitFor({timeout:15000})
  console.log('Shared library download, local removal and re-download passed without temporary package storage')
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
  await prompt.fill('输入项目代号，将英文字母转成大写后返回，每 10 秒循环一次。')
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
  assert.equal(await dialog.locator('.generated-steps pre.source-code').innerText(),step.code)
  assert.equal(await dialog.locator('.generated-steps pre.source-code').evaluate(el=>getComputedStyle(el).color),'rgb(23, 42, 126)')
  await dialog.locator('.composer-plan li').filter({hasText:'持续循环，间隔 10 秒'}).waitFor()
  await shot('assistant-generated')
  // The next turn's mode must not invalidate the previous proposal's approval digest.
  await single.check()
  await dialog.getByRole('checkbox',{name:/已审阅/}).check()
  await btn('校验并应用到草稿',dialog).click()
  await confirm()
  await dialog.waitFor({state:'detached'})
  const node=page.locator('.flow-card').filter({hasText:flow.name})
  const card=node.locator('strong').filter({hasText:flow.name})
  const trigger=node.locator('.loop-trigger')
  const popup=node.locator('.loop-popover')
  const popupMode=popup.getByRole('combobox')
  const interval=popup.getByLabel('间隔（秒）')
  await trigger.filter({hasText:'持续循环'}).click()
  assert.equal(await popupMode.inputValue(),'continuous')
  assert.equal(await interval.inputValue(),'10')
  await popupMode.selectOption('once')
  await popup.waitFor({state:'hidden'})
  await trigger.filter({hasText:'添加循环'}).click()
  await popup.waitFor()
  assert.equal(await popupMode.inputValue(),'continuous')
  assert.equal(await interval.inputValue(),'10')
  await node.locator('.loop-trigger.loop-tag').waitFor()
  const box=await node.boundingBox(),panel=await popup.boundingBox()
  assert.ok(Math.min(Math.abs(box.x+box.width-panel.x),Math.abs(panel.x+panel.width-box.x))<24)
  assert.ok(panel.y<=box.y && panel.y+panel.height>=box.y+box.height)
  await shot('canvas-loop')
  await popup.getByRole('button',{name:'30 秒'}).click()
  assert.equal(await interval.inputValue(),'30')
  assert.equal(await page.locator('.inspector .loop-settings').getByLabel('间隔（秒）').inputValue(),'30')
  await interval.fill('7')
  assert.equal(await popupMode.locator('option[value=finite]').count(),0)
  assert.equal(await interval.inputValue(),'7')
  await page.keyboard.press('Escape')
  await popup.waitFor({state:'hidden'})
  await trigger.click()
  await popup.waitFor()
  assert.equal(await popupMode.inputValue(),'continuous')
  assert.equal(await interval.inputValue(),'7')
  await popupMode.selectOption('once')
  await popup.waitFor({state:'hidden'})
  await trigger.filter({hasText:'添加循环'}).waitFor()
  assert.equal(await node.locator('.loop-tag').count(),0)

  await card.click()
  const repeat=page.locator('.inspector .loop-settings')
  const mode=repeat.getByRole('combobox')
  assert.equal(await mode.inputValue(),'once')
  assert.equal(await page.getByLabel('锁定版本').count(),0)
  await mode.selectOption('continuous')
  assert.equal(await repeat.getByLabel('间隔（秒）').inputValue(),'10')
  await node.locator('.loop-trigger.loop-tag').waitFor()
  assert.equal(await repeat.getByLabel('执行次数').count(),0)
  assert.equal(await page.locator('.bookend.end').count(),0)
  await btn('退出循环').waitFor()
  await repeat.getByLabel('间隔（秒）').fill('1')
  const loop={count:0,interval_seconds:1}
  await header.getByText('草稿已保存到本机',{exact:true}).waitFor()
  const {document}=await readLocal({action:'draftGet',kind:'assistant'})
  assert.equal(document.generatedSteps.length,1)
  assert.equal(document.generatedWorkflows.length,1)
  assert.equal(document.graph[0].uuid,document.generatedWorkflows[0].uuid)
  assert.deepEqual(document.graph[0].loop,loop)
  assert.equal(document.generatedWorkflows[0].nodes[0].uuid,document.generatedSteps[0].uuid)
  assert.deepEqual(await readLocal({action:'list'}),[])
  await btn('返回',header).click()
  await btn('新增助手').click()
  await header.getByText('已恢复本机草稿',{exact:true}).waitFor()
  await card.click()
  assert.equal(await mode.inputValue(),'continuous')
  assert.equal(await repeat.getByLabel('执行次数').count(),0)
  assert.equal(await repeat.getByLabel('间隔（秒）').inputValue(),'1')
  await btn('调试',header).click()
  const run=page.locator('.run-dialog')
  await run.getByLabel('执行范围').selectOption('only')
  await run.getByText(/代号处理流程 输入/).waitFor()
  await btn('关闭',run.locator('footer')).click()
  assert(!calls.includes('run'),'仅预览调试参数，不运行脚本')
  await btn('保存',header).click()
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
      if(kind==='assistant')assert.deepEqual(saved.nodes[0].loop,loop)
    }
  }
  assert.equal(await readLocal({action:'draftGet',kind:'assistant'}),null)
  assert.equal(modelCalls,count+3)
  await checkNavigation(kinds)
  console.log('Desktop empty assistant creation, nested preview, restored draft, debug inputs and version links passed')
}
async function checkRevisions(){
  const targets=[['步骤','整理空格'],['流程','标题标准化'],['助手','报表标题助手']]
  // A revised step is marked Windows/macOS only and leaves the Linux candidate list.
  if(process.platform==='linux')targets.reverse()
  for(const [kind,name] of targets){
    await page.locator('nav').getByTitle(kind+'库',{exact:true}).click()
    await page.locator('aside .list').getByText(name,{exact:true}).click()
    const detail=page.locator('main .detail')
    await detail.getByRole('heading',{name,exact:true}).waitFor()
    await btn('编辑',detail).click()
    const header=page.locator('.editor > header')
    await header.getByRole('heading',{name:'编辑'+kind,exact:true}).waitFor()
    await btn('AI 修订',header).click()
    const title='AI 辅助修订'+kind
    const dialog=page.getByRole('dialog',{name:title,exact:true})
    await dialog.getByRole('heading',{name:title,exact:true}).waitFor()
    await btn('关闭',dialog).click()
    await dialog.waitFor({state:'detached'})
    await btn('返回',header).click()
    await detail.getByRole('heading',{name,exact:true}).waitFor()
    const versions=await readLocal({action:'list'})
    const row=versions.find(v=>v.name===name)
    const get=version=>readLocal({action:'get',uuid:row.uuid,version})
    original=await get(row.version)
    await btn('编辑',detail).click()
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
    await btn('保存',header).click()
    await confirm()
    await detail.getByRole('heading',{name,exact:true}).waitFor()
    assert.equal(await page.locator('nav button[aria-current=page]').getAttribute('title'),kind+'库')
    const matches=(await readLocal({action:'list'})).filter(v=>v.uuid===row.uuid)
    assert.equal(matches.length,1)
    assert.notEqual(matches[0].version,row.version)
    const updated=await get(matches[0].version)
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
  const snippet=settings.getByLabel('OpenCode MCP 配置')
  await snippet.waitFor()
  assert.equal(await btn('OpenCode V1',settings).getAttribute('aria-pressed'),'true')
  const v1=JSON.parse(await snippet.inputValue()).mcp.workflowstudio
  const configured=JSON.parse(fs.readFileSync(area+'/.config/opencode/opencode.json'))
  assert.equal(configured.provider.a.options.apiKey,'private-fixture-key')
  assert.deepEqual(configured.mcp.workflowstudio,v1)
  assert.equal(path.basename(v1.command.at(-1)),'connection.json')
  await shot('mcp-settings')
  await btn('OpenCode V2',settings).click()
  const v2=JSON.parse(await snippet.inputValue()).mcp.servers.workflowstudio
  assert.deepEqual(v1.command,v2.command)
  assert(!JSON.stringify([v1,v2]).includes('fixture-key'))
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
    invoke('create_assistant',{...definition,validate_only:true,nodes:[{...definition.nodes[0],loop:{}}]})
    const checkLoop=(await reply()).structuredContent
    assert(checkLoop.valid)
    assert.deepEqual(checkLoop.loops,[{node:1,count:0,interval_seconds:10}])
    // Verify RE2 through stdio and the Python validator, including a construct
    // supported by RE2 but not by JavaScript's RegExp, and vice versa.
    const match=value=>({op:'regex',path:'/result',value})
    const conditional={...definition,name:'MCP 标题分流助手',nodes:[
      {resource:'标题标准化',depends_on:[],bindings:{},loop:{},end_round:match('^$'),exit_loop:match('(?i)^stop$')},
      {resource:'标题标准化',depends_on:[1],bindings:{text:{node:1,field:'result'}},
        conditions:{1:match('(?i)ticket-\\d+$')}}
    ]}
    const branches=[
      {node:1,action:'end_round',op:'regex',path:'/result'},
      {node:1,action:'exit_loop',op:'regex',path:'/result'},
      {node:2,from:1,action:'condition',op:'regex',path:'/result'}
    ]
    invoke('create_assistant',{...conditional,validate_only:true})
    const checked=(await reply()).structuredContent
    assert(checked.valid,checked.message)
    assert.deepEqual(checked.branches,branches)
    const invalid=structuredClone(conditional)
    invalid.nodes[1].conditions[1]=match('(?=private-pattern)')
    invoke('create_assistant',{...invalid,validate_only:true})
    const rejected=await reply()
    assert.equal(rejected.structuredContent.code,'VALIDATION_ERROR')
    assert.match(rejected.structuredContent.message,/正则表达式无效/)
    assert(!JSON.stringify(rejected).includes('private-pattern'))
    assert.equal((await readLocal({action:'list'})).length,initial)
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
    if(process.platform==='linux'){
      // Check the generated step's platform restriction, then exercise the
      // full output approval path with the portable text fixture.
      assert.equal((await reply()).structuredContent.code,'RUN_FAILED')
      invoke('run_assistant',{resource:'报表标题助手',inputs:{text:'abc-123'}})
      await decide('确认运行','abc-123')
    }
    await decide('发送结果','ABC-123')
    assert.deepEqual((await reply()).structuredContent.outputs,
      process.platform==='linux'?{result:'ABC-123'}:{text:'ABC-123'})
    invoke('create_assistant',conditional)
    await decide('保存到本机','(?i)ticket-')
    const routed=(await reply()).structuredContent
    assert(routed.saved)
    assert.deepEqual(routed.branches,branches)
    invoke('describe_resource',{resource:routed.ref})
    const detail=await reply()
    assert.deepEqual(detail.structuredContent.branches,branches)
    assert.equal(detail.structuredContent.can_run,false)
    assert(!JSON.stringify(detail).includes('(?i)'))
    const [uuid,version]=routed.ref.split('@')
    const stored=await readLocal({action:'get',uuid,version})
    assert.deepEqual(stored.nodes[0].end_round,conditional.nodes[0].end_round)
    assert.deepEqual(stored.nodes[0].exit_loop,conditional.nodes[0].exit_loop)
    assert.deepEqual(stored.nodes[1].conditions.n1,conditional.nodes[1].conditions[1])
    const connection=fs.readFileSync(args.at(-1),'utf8')
    await btn('退出登录').click()
    await confirm()
    await btn('登录').waitFor()
    send('tools/list')
    assert.equal((await reply()).tools.length,6)
    invoke('list_resources')
    assert.equal((await reply()).structuredContent.code,'AUTH_REQUIRED')
    await login()
    assert.ok(fs.readFileSync(args.at(-1),'utf8')===connection)
    invoke('list_resources')
    assert.equal((await reply()).structuredContent.total,initial+4)
    await btn('OpenCode 接入').click()
    await btn('停用接入',settings).click()
    await confirm()
    await btn('启用接入',settings).waitFor()
    assert(!fs.existsSync(args.at(-1)))
    await btn('关闭',settings).click()
    assert.equal(modelCalls,count)
    console.log('OpenCode stdio, regex conditions, desktop approval, nested save, execution, result sharing and revoke passed')
  }finally{
    if(child.pid&&child.exitCode===null&&child.signalCode===null){
      const exited=once(child,'exit')
      child.stdin.end()
      const timeout=setTimeout(()=>child.kill(),3000)
      try{await exited}finally{clearTimeout(timeout)}
    }
  }
}
async function checkPlatform(){
  const count=modelCalls,trigger=btn('平台 AI')
  const dialog=page.getByRole('dialog',{name:'平台 AI',exact:true})
  await trigger.click()
  const text=dialog.locator('textarea')
  const tabs=dialog.getByRole('group',{name:'选择操作'})
  await text.waitFor()
  assert.deepEqual((await tabs.getByRole('button').allInnerTexts()).slice(0,2),['智能对话','OpenCode CLI'])
  assert.equal(await btn('智能对话',tabs).getAttribute('aria-pressed'),'true')
  await shot('platform-welcome')
  platformPrompt=titleRequest
  await text.fill(platformPrompt)
  await text.press('Shift+Enter')
  assert.equal(await text.inputValue(),platformPrompt+'\n')
  await text.press('Enter')
  await page.locator('.action-confirm').getByText(/报表标题助手/).waitFor()
  assert.equal(modelCalls,count)
  await confirm()
  const thread=dialog.getByRole('log')
  await btn('运行助手',thread).waitFor()
  // Switch off history, cancel the preview and send the same follow-up with context.
  const context=btn('管理上下文',dialog)
  await context.click()
  await btn('仅本条',dialog).click()
  platformPrompt=titleQuestion
  await text.fill(titleQuestion)
  await text.press('Enter')
  const review=page.locator('.action-confirm')
  await review.getByText(/在哪里填写标题/).waitFor()
  assert(!(await review.innerText()).includes(titleRequest))
  await btn('取消',review).click()
  assert.equal(await text.inputValue(),titleQuestion)
  await context.click()
  await btn('最近 3 轮',dialog).click()
  await btn('发送',dialog).click()
  await review.getByText(/最近 1 轮问答/).waitFor()
  assert((await review.innerText()).includes(titleAdvice))
  assert.equal(modelCalls,count+1)
  await confirm()
  await thread.getByText('填写运行参数',{exact:true}).waitFor()
  platformPrompt=''
  await shot('platform-ai')
  await context.click()
  await shot('platform-context')
  await btn('重置上下文，保留聊天记录',dialog).click()
  await thread.getByText('已重置上下文').waitFor()
  await text.fill('重新开始')
  await text.press('Enter')
  await review.getByText(/重新开始/).waitFor()
  assert(!(await review.innerText()).includes(titleQuestion))
  await btn('取消',review).click()
  await text.fill('')
  await btn('新对话',dialog).click()
  assert.equal(await thread.getByText(titleRequest).count(),0)
  await text.fill('邮件分类与归档')
  await btn(titleRequest,dialog).click()
  await thread.getByText(titleQuestion).waitFor()
  assert.equal(await text.inputValue(),'')
  // Opt-in storage includes completed turns but excludes drafts.
  const local=dialog.getByRole('switch',{name:'本机保存'})
  assert.equal(await local.getAttribute('aria-checked'),'false')
  await local.click()
  await confirm()
  await dialog.locator('[role=switch][aria-checked=true]').waitFor()
  const stored=await readLocal({action:'chatLoad'})
  assert.equal(stored.history.chats.length,1)
  assert.deepEqual(stored.history.chats[0].turns.map(t=>t.text),[titleRequest,titleQuestion])
  assert(!JSON.stringify(stored.history).includes('邮件分类与归档'))
  const historySearch=dialog.getByLabel('搜索对话')
  await historySearch.fill('在哪里填写')
  assert.equal(await dialog.locator('.chat-row').count(),1)
  await btn(titleRequest,dialog).hover()
  await btn('重命名对话 '+titleRequest,dialog).click()
  await dialog.getByLabel('对话标题').fill('报表处理')
  await btn('保存标题',dialog).click()
  await btn('报表处理',dialog).waitFor()
  await historySearch.fill('')
  await dialog.locator('.chat-row').filter({hasText:'邮件分类与归档'}).hover()
  await btn('删除对话 邮件分类与归档',dialog).click()
  await confirm()
  await dialog.getByText('邮件分类与归档',{exact:true}).waitFor({state:'detached'})
  assert.equal((await readLocal({action:'chatLoad'})).history.chats[0].title,'报表处理')
  await local.click()
  await confirm()
  await dialog.locator('[role=switch][aria-checked=false]').waitFor()
  assert.equal((await readLocal({action:'chatLoad'})).enabled,false)
  await btn('运行助手',thread).click()
  const selector=dialog.getByLabel('选择助手 *')
  await selector.locator('option').filter({hasText:'报表标题助手'}).waitFor({state:'attached'})
  await selector.selectOption({label:'报表标题助手 · 本机'})
  await btn('填写运行参数',dialog).click()
  const run=page.locator('.run-dialog')
  await run.getByRole('textbox',{name:'text',exact:true}).fill('  hello   world ')
  await btn('运行',run).click()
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
    await btn('OpenCode CLI',tabs).click()
    await btn('前往本机配置',dialog).waitFor()
    assert.equal(await text.inputValue(),'')
    await text.fill('仅写入测试文件')
    for(const label of ['核对并执行','选择程序','选择目录'])assert.equal(await btn(label,dialog).count(),0)
    await btn('收起平台 AI',dialog).click()
    await btn('本机配置',page.locator('nav')).click()
    const settings=page.getByRole('dialog',{name:'本机配置',exact:true})
    await btn('OpenCode CLI',settings).click()
    await btn('选择程序',settings).click()
    await btn('选择目录',settings).click()
    await shot('platform-cli-settings')
    assert.equal((await readLocal({action:'cliPaths'})).directory,'')
    await btn('保存并应用',settings).click()
    await settings.waitFor({state:'detached'})
    assert.deepEqual(await readLocal({action:'cliPaths'}),{executable:path.join(area,'opencode'),directory:path.join(area,'custom')})
    await trigger.click()
    await btn('核对并执行',dialog).waitFor()
    assert.equal(await text.inputValue(),'仅写入测试文件')
    await btn('核对并执行',dialog).click()
    assert(!fs.existsSync(area+'/custom/received'))
    await confirm()
    await dialog.getByText('测试文件已写入',{exact:true}).waitFor()
    assert.equal(fs.readFileSync(area+'/custom/received','utf8').trim(),'仅写入测试文件')
    assert.equal(await text.inputValue(),'')
    await shot('platform-cli')
    // A second CLI preview can reference its own last turn without executing
    // another command or sending any of the platform conversation.
    await text.fill('再检查刚才写入的文件')
    await btn('核对并执行',dialog).click()
    await review.getByText(/再检查刚才写入的文件/).waitFor()
    const details=await review.innerText()
    assert(details.includes('测试文件已写入')&&details.includes('仅写入测试文件'))
    assert(!details.includes(titleRequest))
    await btn('取消',review).click()
    await btn('智能对话',tabs).click()
    await thread.getByText(titleQuestion).waitFor()
    assert.equal(await thread.getByText('测试文件已写入').count(),0)
    assert.equal(await text.inputValue(),'')
  }
  await btn('收起平台 AI').click()
  assert.equal(modelCalls,count+2)
  console.log('Platform AI conversation history, context, encrypted opt-in, routing, creation, CLI settings and execution passed')
}
// Use synthetic mail and a per-run temporary checkpoint, never a real mailbox.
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
  const step={...make('step','检查输入'),timeout_seconds:10,confirm_required:true,
    code:'def execute(inputs, context):\n    assert not context.get("long_running")\n    return {"text": inputs["text"].upper()}\n'}
  const repeated=graph('workflow','循环测试流程',step)
  const foreground=graph('assistant','有限次测试助手',repeated)
  foreground.nodes[0].loop={count:2,interval_seconds:1}
  const resources=[listener,flow,assistant,step,repeated,foreground]
  const from=node=>({source:'node',node,path:'/text'})
  function mailFlow(name,code,fields=['text']){
    const input_schema={...schema,required:fields,properties:Object.fromEntries(fields.map(k=>[k,schema.properties.text]))}
    const child={...make('step',name+'步骤'),input_schema,timeout_seconds:5,code}
    const workflow={...graph('workflow',name,child),input_schema}
    workflow.nodes[0].bindings=Object.fromEntries(fields.map(k=>[k,{source:'input',path:'/'+k}]))
    resources.push(child,workflow)
    return workflow
  }
  const poll=mailFlow('检查邮件',`def execute(inputs, context):
    import time
    from pathlib import Path
    done = Path(context["workspace_dir"]) / "last_analysis"
    current = context["iteration"]
    if current == 2:
        assert time.monotonic() - float(done.read_text()) >= 10
        return {"text": ""}
    return {"text": inputs["text"] + "-" + str(current)}
`)
  const topic=mailFlow('分析主题',`def execute(inputs, context):
    import time
    time.sleep(0.2)
    return {"text": "topic:" + inputs["text"]}
`)
  const priority=mailFlow('判断优先级',`def execute(inputs, context):
    return {"text": "priority:" + inputs["text"]}
`)
  const analysis=mailFlow('汇总本轮分析',`def execute(inputs, context):
    import time
    from pathlib import Path
    done = Path(context["workspace_dir"]) / "last_analysis"
    expected = 3 if done.exists() else 1
    mail = "${text}-" + str(expected)
    assert context["iteration"] == expected
    assert inputs == {"topic": "topic:" + mail, "priority": "priority:" + mail}
    done.write_text(str(time.monotonic()))
    return {"text": mail}
`,['topic','priority'])
  const background=graph('assistant','邮件分析助手',poll)
  background.category='邮件处理'
  background.description='检查本轮邮件，分析主题和优先级，汇总后等待 10 秒再检查。'
  background.scenarios=['定期检查邮件并按轮汇总分析结果']
  background.nodes[0].loop={count:0,interval_seconds:10}
  for(const [id,child] of [['topic',topic],['priority',priority]]){
    background.nodes.push({id,uuid:child.uuid,version,depends_on:['n1'],bindings:{text:from('n1')}})
  }
  background.nodes.push({id:'merge',uuid:analysis.uuid,version,depends_on:['topic','priority'],
    bindings:{topic:from('topic'),priority:from('priority')}})
  background.outputs.text=from('merge')
  for(const spec of [...resources,background])await readLocal({action:'save',spec})
  await page.locator('nav').getByTitle('助手库',{exact:true}).click()
  await page.locator('aside').getByTitle('刷新',{exact:true}).click()
  await page.locator('aside .list').getByText(assistant.name,{exact:true}).waitFor()
  const nav=page.locator('nav').getByTitle('长期运行助手',{exact:true})
  const row=page.getByRole('row').filter({hasText:assistant.name})
  await nav.click()
  await page.getByText('暂无正在运行的循环助手').waitFor()
  assert.equal(await page.getByRole('row').count(),0)
  await btn('前往助手库').click()
  await page.locator('aside .list').getByText(assistant.name,{exact:true}).click()
  await page.locator('main .detail').getByRole('heading',{name:assistant.name,exact:true}).waitFor()
  await btn('启动监听').click()
  const form=page.getByRole('dialog',{name:'启动监听'})
  assert.equal(await form.getByLabel(/监听步骤/).inputValue(),listener.uuid+'@'+version)
  await form.getByRole('textbox',{name:'text',exact:true}).fill(text)
  const stopped=resource=>page.waitForFunction(async uuid=>{
    const result=await window.workflow.request({action:'residentList'})
    return result.ok&&!result.data.some(j=>j.uuid===uuid&&!j.endedAt)
  },resource.uuid,{polling:150})
  try{
    await btn('启动监听',form).click()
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
    assert.deepEqual(result,{text:'  HELLO   WORLD  '})
    const live=await readLocal({action:'residentList'})
    assert.equal(live.find(j=>j.uuid===assistant.uuid).status,'running')
    assert(!JSON.stringify(live).includes(text))
    await nav.click()
    await btn('停止',row).click()
    await btn('确认停止').click()
    await stopped(assistant)
    await row.waitFor({state:'detached'})
    await page.getByText('暂无正在运行的循环助手').waitFor()
    assert.equal(await nav.locator('small').innerText(),'0')

    await btn('前往助手库').click()
    // Count-limited versions remain unchanged until explicitly saved.
    await page.locator('aside .list').getByText(foreground.name,{exact:true}).click()
    await btn('编辑',page.locator('main .detail')).click()
    await page.locator('.editor .notice').filter({hasText:'持续循环'}).waitFor()
    await page.locator('.editor .loop-tag').filter({hasText:'持续循环'}).waitFor()
    await btn('返回',page.locator('.editor > header')).click()
    assert.equal((await readLocal({action:'get',uuid:foreground.uuid,version})).nodes[0].loop.count,2)
    await page.locator('aside .list').getByText(background.name,{exact:true}).click()
    await page.locator('.preview .loop-tag').filter({hasText:'每轮执行'}).first().waitFor()
    assert.equal(await page.locator('.preview .loop-tag').filter({hasText:'每轮执行'}).count(),3)
    assert.equal(await page.locator('.preview .wire.per-round').count(),4)
    await shot('mail-loop')
    await checkResize(true)
    // Inspecting a downstream node must not silently start a nested loop.
    await btn('编辑',page.locator('main .detail')).click()
    const header=page.locator('.editor > header')
    await checkResize(false)
    const follower=page.locator('.flow-card').filter({hasText:'分析主题'})
    await follower.locator('.loop-trigger').filter({hasText:'每轮执行'}).click()
    const popover=follower.locator('.loop-popover')
    await popover.getByText(/无需另设循环/).waitFor()
    assert.equal(await popover.getByRole('combobox').inputValue(),'once')
    assert.equal(await popover.getByLabel('间隔（秒）').count(),0)
    await shot('mail-follower')
    await page.keyboard.press('Escape')
    await popover.waitFor({state:'hidden'})
    await btn('调试',header).click()
    const run=page.locator('.run-dialog')
    await run.locator('.loop-overview').getByText(/检查邮件.*调试 1 轮/).waitFor()
    assert.equal(await run.locator('.loop-overview p').filter({hasText:'调试 1 轮'}).count(),1)
    await run.getByLabel('执行范围').selectOption('from')
    await run.getByLabel('起始节点').selectOption('topic')
    assert.equal(await run.locator('.loop-overview').count(),0)
    await btn('关闭',run.locator('footer')).click()

    // Put the poll and two parallel analyses in one scheduling unit. The
    // separate summary must receive every round, after both members return.
    const board=page.locator('.editor .graph-shell')
    const tools=board.locator('.board-tools')
    const exitTarget=await btn('退出循环',board).boundingBox()
    const viewport=await board.locator('.board-scroll').boundingBox()
    assert(exitTarget.y>=viewport.y&&exitTarget.y+exitTarget.height<=viewport.y+viewport.height)
    // Regex on one branch, default empty check on the other.
    const edge=board.getByRole('button',{name:'设置连线条件 n1 → topic',exact:true})
    await edge.click()
    const branch=page.getByRole('dialog',{name:'连线条件',exact:true})
    await branch.getByLabel('执行条件').selectOption('eq')
    await branch.getByLabel('判断对象').selectOption('/text')
    await branch.getByLabel('比较值').fill('urgent')
    await btn('应用条件',branch).click()
    await edge.click()
    assert.equal(await branch.getByLabel('比较值').inputValue(),'urgent')
    await branch.getByLabel('执行条件').selectOption('not_empty')
    await shot('branch-condition')
    await btn('应用条件',branch).click()
    await edge.click()
    await branch.getByLabel('执行条件').selectOption('regex')
    const pattern=branch.locator('.branch-pattern')
    assert.equal(await branch.getByLabel('判断对象').inputValue(),'/text')
    assert(await btn('应用条件',branch).isDisabled())
    await pattern.fill('[')
    await branch.getByText(/正则表达式无效/).waitFor()
    assert(await btn('应用条件',branch).isDisabled())
    await shot('regex-error')
    const subjectPattern='(?i)input-\\d+$'
    await pattern.fill(subjectPattern)
    await branch.locator('button[type=submit]:enabled').waitFor()
    await shot('regex-condition')
    await btn('应用条件',branch).click()
    await edge.click()
    assert.equal(await pattern.inputValue(),subjectPattern)
    await btn('取消',branch).click()
    await btn('n1 输出口',board).click()
    await btn('本轮结束',board).click()
    const endRound=page.getByRole('dialog',{name:'本轮结束条件',exact:true})
    assert.equal(await endRound.getByLabel('执行条件').inputValue(),'empty')
    await endRound.getByLabel('判断对象').selectOption('/text')
    await shot('round-end-condition')
    await endRound.getByLabel('执行条件').selectOption('regex')
    await endRound.locator('.branch-pattern').fill('^$')
    await btn('应用条件',endRound).click()
    await board.locator('.wire.end-round').waitFor()
    // End every round, including both rounds with mail. Only the empty
    // second round should skip the two analyses and their join.
    await btn('设置本轮结束条件 n1',board).click()
    assert.equal(await endRound.getByLabel('判断对象').inputValue(),'/text')
    assert.equal(await endRound.locator('.branch-pattern').inputValue(),'^$')
    await endRound.getByLabel('执行条件').selectOption('always')
    await btn('应用条件',endRound).click()
    assert.equal(await board.locator('.bookend.end').count(),0)
    const exitLoop=page.getByRole('dialog',{name:'退出循环条件',exact:true})
    const exitValue='stop-1'
    await btn('n1 输出口',board).click()
    await btn('退出循环',board).click()
    assert.equal(await exitLoop.locator('option[value=always]').count(),0)
    await exitLoop.getByLabel('执行条件').selectOption('eq')
    await exitLoop.getByLabel('判断对象').selectOption('/text')
    await exitLoop.getByLabel('比较值').fill(exitValue)
    await shot('exit-loop-condition')
    await btn('应用条件',exitLoop).click()
    await board.locator('.wire.exit-loop').waitFor()
    await btn('设置退出循环条件 n1',board).click()
    assert.equal(await exitLoop.getByLabel('比较值').inputValue(),exitValue)
    await btn('移除退出循环条件',exitLoop).click()
    await board.locator('.wire.exit-loop').waitFor({state:'detached'})
    await board.locator('.wire.end-round').waitFor()
    await btn('设置退出循环条件',board).click()
    await exitLoop.getByLabel('执行条件').selectOption('regex')
    await exitLoop.getByLabel('判断对象').selectOption('/text')
    const exitPattern='^'+exitValue+'$'
    await exitLoop.locator('.branch-pattern').fill(exitPattern)
    await btn('应用条件',exitLoop).click()
    await checkBackground('.editor .board-scroll',warmWhite)
    await checkBackground('.editor .card-drag',white)
    await shot('round-end-editor')
    const pick=name=>board.locator('.card-drag').filter({hasText:name}).click()
    await btn('收起节点详情',board).click()
    await btn('组合循环',tools).click()
    await pick('检查邮件')
    assert(await btn('应用循环',tools).isDisabled())
    await pick('汇总本轮分析')
    await board.getByText(/请把中间流程一起选入/).waitFor()
    assert(await btn('应用循环',tools).isDisabled())
    await pick('汇总本轮分析')
    await pick('分析主题')
    await pick('判断优先级')
    assert.equal(await board.locator('.card-drag[aria-pressed=true]').count(),3)
    const settings=board.locator('.group-picker')
    assert.equal(await settings.getByLabel('间隔（秒）').inputValue(),'10')
    assert.equal(await settings.getByLabel('执行次数').count(),0)
    await settings.getByLabel('间隔（秒）').fill('7')
    await shot('choose-group')
    await btn('应用循环',tools).click()
    assert.equal(await board.locator('.flow-card[data-group=g1]').count(),3)
    await board.locator('.loop-groups button').filter({hasText:/3 个流程.*持续循环.*7 秒/}).waitFor()
    await follower.locator('.loop-trigger').click()
    assert.equal(await popover.getByRole('combobox').inputValue(),'continuous')
    await btn('10 秒',popover).click()
    await btn('编辑成员',popover).click()
    await pick('判断优先级')
    await btn('取消',tools).click()
    assert.equal(await board.locator('.flow-card[data-group=g1]').filter({hasText:'间隔 10 秒'}).count(),3)
    await header.getByText('草稿已保存到本机',{exact:true}).waitFor()
    await btn('返回',header).click()
    await btn('编辑',page.locator('main .detail')).click()
    await header.getByText('已恢复本机草稿',{exact:true}).waitFor()
    await board.locator('.loop-groups button').filter({hasText:/3 个流程.*持续循环.*10 秒/}).waitFor()
    await btn('调试',header).click()
    const overview=run.locator('.loop-overview p[data-group=g1]')
    await overview.filter({hasText:/检查邮件.*分析主题.*判断优先级.*调试 1 轮/}).waitFor()
    await run.getByLabel('执行范围').selectOption('from')
    await run.getByLabel('起始节点').selectOption('topic')
    assert(!/检查邮件|判断优先级/.test(await overview.innerText()))
    await run.getByLabel('执行范围').selectOption('all')
    await run.getByRole('textbox',{name:'text',exact:true}).fill(text)
    await btn('运行',run.locator('footer')).click()
    await run.locator('pre').filter({hasText:text+'-1'}).waitFor()
    await run.locator('.trace details[data-downstream=true] summary').filter({hasText:'汇总本轮分析'}).filter({hasText:'第 1 轮'}).first().waitFor()
    await run.locator('.trace details[data-group=g1] summary').filter({hasText:/组内.*分析主题.*第 1 轮/}).first().waitFor()
    await btn('关闭',run.locator('footer')).click()
    await btn('保存',header).click()
    await confirm()
    await page.locator('.preview .loop-groups').getByText(/3 个流程.*持续循环/).waitFor()
    await page.locator('.preview .branch-summary').getByText('text 匹配正则表达式「'+subjectPattern+'」').waitFor()
    await page.locator('.preview .branch-summary').getByText('n1 → 本轮结束').waitFor()
    await page.locator('.preview .branch-summary').getByText('n1 → 退出循环').waitFor()
    await page.locator('.preview .wire.exit-loop').waitFor()
    assert.equal(await page.locator('.preview .bookend.end').count(),0)
    await page.locator('.preview .wire.end-round').waitFor()
    const active=(await readLocal({action:'list'})).find(r=>r.uuid===background.uuid)
    const saved=await readLocal({action:'get',uuid:active.uuid,version:active.version})
    for(const n of saved.nodes){
      assert.deepEqual(n.loop,n.id==='merge'?undefined:{group:'g1',count:0,interval_seconds:10})
      assert.deepEqual(n.conditions,n.id==='topic'?{n1:{op:'regex',path:'/text',value:subjectPattern}}:undefined)
      assert.deepEqual(n.end_round,n.id==='n1'?{op:'always'}:undefined)
      assert.deepEqual(n.exit_loop,n.id==='n1'?{op:'regex',path:'/text',value:exitPattern}:undefined)
    }
    background.version=active.version
    await page.locator('.preview').scrollIntoViewIfNeeded()
    await shot('loop-group')
    await btn('启动循环',page.locator('main .detail')).click()
    await overview.filter({hasText:/检查邮件.*分析主题.*判断优先级.*持续循环/}).waitFor()
    await run.getByRole('textbox',{name:'text',exact:true}).fill(text)
    const before=agreements.length
    await btn('启动循环',run).click()
    const task=page.getByRole('row').filter({hasText:background.name})
    await task.getByText('运行中',{exact:true}).waitFor()
    assert.equal(await page.locator('.resident-grid tbody tr').count(),1)
    await btn('详情',task).click()
    const rounds=detail.locator('li[data-status=loop_wait]')
    await rounds.filter({hasText:'第 1 轮'}).first().waitFor({timeout:15000})
    await rounds.filter({hasText:'第 2 轮'}).first().waitFor({timeout:25000})
    await rounds.filter({hasText:'本轮无产出，等待下一轮'}).first().waitFor()
    for(const name of ['分析主题','判断优先级','汇总本轮分析']){
      await detail.locator('li[data-status=skipped][data-round-ended=true]').filter({hasText:name}).first().waitFor()
    }
    await task.getByText('运行中',{exact:true}).waitFor()
    await shot('no-mail-wait')
    await rounds.filter({hasText:'第 3 轮'}).first().waitFor({timeout:25000})
    await detail.locator('li[data-downstream=true]').filter({hasText:'汇总本轮分析'}).filter({hasText:'第 3 轮'}).first().waitFor()
    assert.equal(await rounds.count(),3)
    assert.equal(await rounds.filter({hasText:'循环组 1'}).count(),3)
    await detail.locator('li[data-group=g1]').filter({hasText:/组内.*判断优先级.*第 3 轮/}).first().waitFor()
    const job=(await readLocal({action:'residentList'})).find(j=>j.uuid===background.uuid)
    for(const child of [poll,topic,priority,analysis]){
      const completed=job.events.filter(e=>e.status==='success'&&e.name===child.name)
      assert.deepEqual(completed.map(e=>e.iteration),child===poll?[3,2,1]:[3,1])
    }
    const finish=job.events.find(e=>e.name===analysis.name&&e.status==='success'&&e.iteration===1)
    const restart=job.events.find(e=>e.name===poll.name&&e.status==='running'&&e.iteration===2)
    assert(restart.at-finish.at>=9900)
    const waits=job.events.filter(e=>e.status==='loop_wait')
    assert.deepEqual(waits.map(e=>[e.iteration,e.round_ended,!!e.no_output]),
      [[3,true,false],[2,true,true],[1,true,false]])
    const empty=waits[1]
    assert.equal(job.status,'running')
    const retry=job.events.find(e=>e.name===poll.name&&e.status==='running'&&e.iteration===3)
    assert(retry.at-empty.at>=9900)
    assert(!JSON.stringify(job).includes(text))
    assert.deepEqual(agreements.slice(before),['启动长期运行助手'])
    assert(!(await detail.innerText()).includes(text))
    await shot('workflow-loop')
    await btn('关闭详情',detail).click()
    await btn('停止',task).click()
    await btn('确认停止').click()
    await stopped(background)
    await task.waitFor({state:'detached'})
    const [record]=await readLocal({action:'history',uuid:background.uuid,version:background.version})
    assert.equal(record.events.find(e=>e.node_path.join('/')==='merge').iteration,3)
    assert(!JSON.stringify(record).includes(text))
    await page.getByText('暂无正在运行的循环助手').waitFor()

    // Repeat with the exit value. No downstream runs or ten-second wait.
    await readLocal({action:'residentStart',uuid:background.uuid,version:background.version,loop:true,inputs:{text:'stop'}})
    await page.getByText(/已满足退出条件，循环已结束/).waitFor()
    await stopped(background)
    const exited=(await readLocal({action:'residentList'})).find(j=>j.uuid===background.uuid)
    assert.equal(exited.status,'completed')
    assert.equal(exited.loop_exited,true)
    assert(exited.events.some(e=>e.status==='loop_exit'&&e.name===poll.name))
    assert(!exited.events.some(e=>e.status==='loop_wait'))
    for(const child of [topic,priority,analysis]){
      assert(exited.events.some(e=>e.status==='skipped'&&e.loop_exited&&e.name===child.name))
    }
    assert(!JSON.stringify(exited).includes(exitValue))
    await shot('loop-exited')

    // A failed background run must not silently disappear or leave an idle row.
    await readLocal({action:'residentStart',uuid:background.uuid,version:background.version,loop:true,inputs:{}})
    const error=page.getByRole('alert').filter({hasText:'运行失败'})
    await error.waitFor()
    await stopped(background)
    await task.waitFor({state:'detached'})
    await btn('关闭',error).click()
    await error.waitFor({state:'detached'})
    await btn('前往助手库').click()
    await page.locator('aside .list').getByText(background.name,{exact:true}).click()
    await btn('启动循环',page.locator('main .detail')).click()
    await run.locator('.run-history > summary').click()
    await run.locator('.run-history').getByText(/已按条件退出循环/).first().waitFor()
    const savedRun=run.locator('.run-history details').filter({hasText:'merge · 下游 · 第 3 轮'})
    await savedRun.locator('summary').click()
    await savedRun.locator('p[data-downstream=true]').filter({hasText:'merge · 下游 · 第 3 轮'}).first().waitFor()
    await btn('关闭',run.locator('footer')).click()
    assert.equal(modelCalls,count)
    console.log('Listener, legacy loop, 10s mail group, empty middle round, branches, history, manual stop and conditional exit passed')
  }finally{
    const remaining=await readLocal({action:'residentList'})
    for(const resource of [assistant,background])if(remaining.some(j=>j.uuid===resource.uuid&&!j.endedAt)){
      await readLocal({action:'residentStop',uuid:resource.uuid,version:resource.version})
      await stopped(resource)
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
   await addTestData('file')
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
 assert.equal(window.icon,path.join(client,'dist','app-icon.png'))
 assert.ok(fs.existsSync(window.icon))
 browser=await chromium.launch({headless:true,...(chrome?{executablePath:chrome}:{channel:'chrome'})})
 page=await browser.newPage({viewport:{width:1280,height:720}})
 page.setDefaultTimeout(6000)
 page.on('pageerror',e=>errors.push(e.message))
 await page.exposeFunction('invoke',async req=>{
    calls.push(req.action)
    if(req.action==='upload'&&failUploadAt>0&&--failUploadAt===0)return {ok:false,error:'模拟连接中断'}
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
     onProgress:subscribe('wf:progress'),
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
 const checkLogo=async(selector,asset)=>{
   const logo=page.locator(selector+' .brand img')
   await logo.evaluate(img=>img.decode())
   assert.equal(await logo.getAttribute('src'),'./'+asset)
 }
 await checkLogo('.signin-panel','app-icon.png')
 await checkBackground('.signin',warmWhite)
 await checkBackground('.signin-panel',white)
 await checkBackground('input[name=login]',white)
 await btn('登录').click()
 await page.getByText('请输入账号',{exact:true}).waitFor()
 assert.equal(await page.evaluate(()=>document.activeElement.name),'login')
 await page.locator('input[name=login]').fill('admin')
 await btn('登录').click()
 await page.getByText('请输入密码',{exact:true}).waitFor()
 assert.equal(await page.evaluate(()=>document.activeElement.name),'password')
 const marks=page.locator('.signin-panel label .required-mark')
 assert.deepEqual(await marks.evaluateAll(nodes=>nodes.map(el=>getComputedStyle(el).color)),
   ['rgb(173, 37, 60)','rgb(173, 37, 60)'])
 await shot('login')
 await btn('OpenCode 接入').click()
 await page.getByText('本机已启用',{exact:true}).waitFor()
 await btn('关闭 OpenCode 接入').click()
 await btn('本机配置').click()
 await page.locator('#WF_URL').fill('http://foreign.test')
 await btn('保存并应用').click()
 await page.getByText('远程登录服务必须使用 HTTPS。').waitFor()
 await page.locator('#WF_URL').fill(url)
 await btn('保存并应用').click()
 await page.getByText('登录至 '+url).waitFor()
 await login()
 await page.locator('.empty h2').waitFor()
 // Simulate a two-hour suspend in the main process. Renewal must use the
 // disposable server's real API and keep the same account in the renderer.
 const beforeSleep=await readLocal({action:'session'})
 const now=Date.now
 try{
   Date.now=()=>now()+2*3600000
   electron.powerMonitor.emit('resume')
   assert.deepEqual(await readLocal({action:'session'}),beforeSleep)
 }finally{Date.now=now}
 assert.equal(await page.locator('nav button[aria-current=page]').getAttribute('title'),'助手库')
 assert.deepEqual(await readLocal({action:'list'}),[])
 await checkLogo('nav','twin-flow.svg')
 await shot('empty')
 const blue='rgb(23, 42, 126)'
 for(const selector of ['nav','aside .create .primary']){
   assert.equal(await page.locator(selector).evaluate(el=>getComputedStyle(el).backgroundColor),blue)
 }
 const selected=page.locator('nav button[aria-current=page]')
 for(const selector of ['nav button[aria-current=page]','aside','.empty','aside .search input']){
   await checkBackground(selector,white)
 }
 await checkBackground('html',warmWhite)
 assert.equal(await selected.evaluate(el=>getComputedStyle(el).color),blue)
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
 await addTestData('file')
 assert.equal(calls.filter(x=>x==='seed').length,0)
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
 await checkWorkspaceOrder()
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
 await page.locator('nav').getByTitle('流程库',{exact:true}).click()
 await btn('新增流程').click()
 await page.locator('.palette button').first().waitFor()
 await shot('editor')
 await btn('返回').click()
 await addTestData('text')
 // The detail canvas navigates directly into the child's resource library.
 await page.locator('.preview .card-drag').filter({hasText:'标题标准化'}).click()
 await page.locator('aside header').getByRole('heading',{name:'流程库'}).waitFor()
 await page.locator('.preview .card-drag').filter({hasText:'整理空格'}).click()
 await page.locator('aside header').getByRole('heading',{name:'步骤库'}).waitFor()
 await page.locator('main .detail').getByRole('heading',{name:'整理空格'}).waitFor()
 assert.equal(calls.filter(x=>x==='seed').length,0)
 await checkNavigation(kinds)
 if(process.platform!=='linux')await checkRevisions()
 await checkOpenCode()
 await checkPlatform()
 if(process.platform==='linux')await checkRevisions()
 await checkResident()
 await checkCategories()
 await checkSharedDownload(url)
 await btn('退出登录').click()
 await confirm()
 await btn('登录').waitFor()
 assert.deepEqual(errors,[])
 assert.deepEqual(agreements,['本机配置','本机配置',...(process.platform==='linux'?[]:['关键步骤确认']),'本机执行确认',
   ...(process.platform==='win32'?[]:['交给 OpenCode CLI']),'启动长期运行助手','本机执行确认','本机执行确认','启动长期运行助手','启动长期运行助手','启动长期运行助手'])
 console.log('Desktop login, settings, credentials, confirmation, layout, output, navigation, AI revision and logout passed')
})().catch(async e=>{console.log(errors,calls);console.error(e);if(page&&!page.isClosed())await shot('error');process.exitCode=1}).finally(async()=>{
  globalThis.fetch=realFetch
  await browser?.close()
  window?.emit('closed')
  appEvents.emit('will-quit')
  if(server.pid&&server.exitCode===null&&server.signalCode===null){
    const stopped=once(server,'exit')
    server.kill()
    await stopped
  }
  fs.rmSync(area,{recursive:true,force:true,maxRetries:5})
})
