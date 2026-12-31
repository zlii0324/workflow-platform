import {useEffect,useRef,useState} from 'react'
import {ArrowRight,CheckCircle2,Send,Sparkles,X} from 'lucide-react'
import {RequiredMark} from './RequiredMark.tsx'
import {categoryName} from './categories.ts'
import {compileGraph,loopScope,type Card} from './graph.ts'
import {key,kinds,loopGroupLabel,ref,parseObject,pretty,type Kind,type Meta,type Spec} from './model.ts'
import {generatedSummary,referencedGenerated,type Generated} from './generated.ts'
import {useSession,type ModelProgress} from './session.tsx'
import {AiSettingsButton} from './AiSettings.tsx'
import {confirmAction} from './confirm.ts'
import {sendKey} from './composeKeys.ts'
import './composer.css'

type Settings={endpoint:string;model:string;testMessage:string}
type Preview={
  settings:Settings;digest:string;timeoutSeconds:number;catalog:Spec[];stepCatalog?:Spec[]
  body:{max_tokens?:number;messages:{role:string;content:string}[]};retryInstruction:string
  progressive?:{maxCalls:number;implementationInstruction:string}
}
type Stages={calls:number;steps:number;workflows:number}
type Patch=Generated & {
  name:string;description:string;scenes:string;category:string;tags:string;changelog:string;graph?:Card[]
  input?:string;output?:string;code?:string;timeout?:number;confirm?:boolean;abilities?:string[];platforms?:string[]
  deps?:string;idempotent?:boolean;retries?:number;interval?:number
}
type Props={initialPrompt?:string;consumed?:()=>void;kind:Kind;base?:Spec;draft:{name:string;tags:string;category:string};onApply:(patch:Patch)=>void}
type Proposal={name:string;description:string;scenarios:string[];category?:string;tags?:string[];code?:string;nodes?:Card[]}
type Turn={request:string;reply:string}
const errorText=(e:unknown)=>e instanceof Error?e.message:'请求失败，请重试。'
const generating='模型正在生成方案…'
const duration=(seconds:number)=>seconds%60?seconds+' 秒':seconds/60+' 分钟'
const phaseNames={plan:'规划方案',implement:'编写步骤',validate:'本机校验',assemble:'本机组装'}

function GenerationProgress({progress,maxCalls}:{progress?:ModelProgress;maxCalls?:number}){
  const {call}=useSession()
  const [elapsed,tick]=useState(0)
  const [stopping,stop]=useState(false)
  const [error,fail]=useState('')
  const button=useRef<HTMLButtonElement>(null)
  useEffect(()=>{
    button.current?.scrollIntoView({block:'nearest'})
    const start=Date.now()
    const timer=window.setInterval(()=>tick(Math.floor((Date.now()-start)/1000)),1000)
    return ()=>window.clearInterval(timer)
  },[])
  async function cancel(){
    if(stopping)return
    stop(true)
    try{
      const confirmed=await confirmAction('停止等待模型回复？',(maxCalls?'将停止后续调用并丢弃本轮结果。':'本次回复将被丢弃。')+'已发送的请求仍可能产生费用。你的需求会保留。','停止等待')
      if(confirmed&&button.current)await call('llmCancel')
    }catch(e){fail(errorText(e))}
    finally{stop(false)}
  }
  return <footer className="composer-progress">
    <div className="grow">
      <strong role="status">{maxCalls?<>
        {progress?phaseNames[progress.phase]:'准备生成'} · 已调用 {progress?.calls??0}/{maxCalls} 次
        {!!progress?.total&&<> · 已完成 {progress.completed}/{progress.total} 个新步骤</>}
      </>:generating}</strong>
      <small>已等待 {elapsed} 秒</small>
    </div>
    {error&&<span role="alert">{error}</span>}
    <button type="button" ref={button} disabled={stopping} onClick={cancel}>{stopping?'正在确认…':'停止等待'}</button>
  </footer>
}

export function Composer(props:Props){
  const [open,show]=useState(!!props.initialPrompt)
  useEffect(()=>{if(props.initialPrompt)props.consumed?.()},[])
  return <>
    <button type="button" className="composer-trigger" onClick={()=>show(true)}>
      <Sparkles/>{props.base?'AI 修订':props.kind==='step'?'AI 生成步骤':'AI 编排'}
    </button>
    {open&&<ComposerDialog {...props} close={()=>show(false)}/>}
  </>
}

function ComposerDialog({kind,base,draft,onApply,close,initialPrompt}:Props & {close:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null)
  const {call,refreshCatalog}=useSession()
  const step=kind==='step'
  const title=(base?'AI 辅助修订':'AI 辅助创建')+kinds[kind]
  const [includeSource,attach]=useState(false)
  const [progressive,setProgressive]=useState(!base)
  const [progress,showProgress]=useState<ModelProgress>()
  const revision=base?{base:ref(base),includeSource}:{}
  const [settings,configure]=useState<Settings>()
  const [testResult,report]=useState<{ok:boolean;message:string}>()
  const [busy,wait]=useState('读取模型配置…'),[error,fail]=useState('')
  const [history,setHistory]=useState<Turn[]>([]),[prompt,write]=useState(initialPrompt??'')
  const [preview,review]=useState<Preview>(),[sent,remember]=useState<Preview & Generated & {includeSource:boolean;stages?:Stages}>()
  const [consent,agree]=useState(false),[checked,check]=useState(false)
  const [name,setName]=useState(''),[description,describe]=useState(''),[scenes,setScenes]=useState('')
  const [code,setCode]=useState(''),[config,setConfig]=useState('')
  const locked=useRef(false)
  const errorBox=useRef<HTMLDivElement>(null)
  const requestField=useRef<HTMLTextAreaElement>(null)
  const [allowRetry,permitRetry]=useState(true)
  const [invalid,mark]=useState('')
  const turns=history.map(t=>t.request)
  const instructions=[...turns,prompt.trim()]
  const pending=sent&&!step?previewGenerated(kind,config,sent):undefined
  useEffect(()=>{
    dialog.current?.showModal()
    void loadSettings()
  },[])
  useEffect(()=>{
    if(error)errorBox.current?.scrollIntoView({block:'nearest'})
    else if(!busy&&!preview&&!sent)requestField.current?.focus()
  },[error,busy,preview,sent])
  async function once(action:()=>Promise<void>){
    if(busy||locked.current)return
    locked.current=true
    try{await action()}finally{locked.current=false}
  }
  async function discard(){
    if((history.length||prompt.trim())&&!await confirmAction('关闭 AI 对话？','尚未应用的方案和对话内容会被清除，本机草稿保持不变。','关闭对话'))return
    close()
  }
  async function loadSettings(){
    wait('读取模型配置…');fail('');configure(undefined);report(undefined)
    review(undefined);remember(undefined);agree(false);check(false);setHistory([]);attach(false)
    try{configure((await call<{settings:Settings}>('llmPreview',{kind,turns:[],progressive})).settings)}
    catch(e){fail(errorText(e))}
    finally{wait('')}
  }
  async function testConnection(){
    if(busy||!settings)return
    if(!await confirmAction('测试模型连接？','将向 '+settings.endpoint+' 发送固定短消息，可能产生一次调用费用。','测试连接'))return
    wait('正在测试连接…');report(undefined)
    try{
      await call('llmTest')
      report({ok:true,message:'连接成功，模型已回复 OK。'})
    }catch(e){report({ok:false,message:'测试失败。'+errorText(e)})}
    finally{wait('')}
  }
  async function inspect(){
    if(!prompt.trim()||busy)return
    fail('');wait('正在本机检查发送范围…');agree(false)
    try{
      const next=await call<Preview>('llmPreview',{kind,turns:instructions,...revision,progressive})
      if(!!next.progressive!==progressive)throw Error('预览的生成方式与当前选择不一致，请重新核对。')
      configure(next.settings);review(next)
    }
    catch(e){fail(errorText(e))}
    finally{wait('')}
  }
  function compile(cards:Card[],catalog:Spec[]){
    if(!Array.isArray(cards))throw Error('编排内容须为节点数组。')
    const parts=cards.map(c=>{
      if(!Number.isFinite(c.x)||!Number.isFinite(c.y)||c.x<0||c.y<0||c.x>100000||c.y>100000)throw Error('节点位置无效。')
      const part=catalog.find(r=>key(r)===key(c))
      if(!part)throw Error('只能使用本次检索到的本机版本或已预览的新资源。')
      return part
    })
    return compileGraph(kind==='assistant'?'assistant':'workflow',cards,parts)
  }
  async function generate(){
    if(!preview||!consent||busy)return
    const cost=preview.progressive?'本轮先规划，再按需逐步生成，最多计费 '+preview.progressive.maxCalls+' 次。可中途停止，不自动重试。':
      allowRetry?'返回格式或校验异常时自动重新生成一次，最多计费两次。':'本次发送可能产生一次调用费用。'
    if(!await confirmAction('确认发送生成请求？','将向 '+preview.settings.endpoint+' 发送已核对的内容。'+(includeSource?'本次包含原版 Python 源码，请确保已获准向此服务提供代码。':'')+cost,'发送并生成'))return
    fail('');showProgress(undefined);wait(generating)
    let unsubscribe:(()=>void)|undefined
    try{
      // Subscribe before invoking the main process so the first planning event isn't lost.
      if(preview.progressive)unsubscribe=window.workflow?.onModelProgress?.(showProgress)
      const result=await call<(Generated & {value:Proposal;retried?:boolean;stages?:Stages})|{question:string}>('llmGenerate',
        {kind,turns:instructions,...revision,digest:preview.digest,consent:true,
          progressive:!!preview.progressive,allowRetry:!preview.progressive&&allowRetry})
      if('question' in result){
        setHistory([...history,{request:prompt.trim(),reply:result.question}]);remember(undefined)
      }else{
        const {name,description,scenarios,code,nodes,...options}=result.value
        const generated=referencedGenerated(kind,nodes,result)
        const catalog=[...preview.catalog,...(kind==='assistant'?generated.generatedWorkflows:generated.generatedSteps)]
        if(!step)compile(nodes!,catalog)
        setName(base?draft.name.trim()||base.name:name);describe(description);setScenes(scenarios.join('\n'));setCode(code??'')
        const defaults={...options}
        defaults.category=categoryName(draft.category)||undefined
        if(base)defaults.tags=draft.tags.split(/[,，]/).map(t=>t.trim()).filter(Boolean)
        setConfig(pretty(step?defaults:{...defaults,nodes}))
        remember({...preview,catalog,...generated,includeSource,stages:result.stages});check(false);mark('')
        setHistory([...history,{request:prompt.trim(),reply:(result.retried?'已自动重新生成一次。':'')+'已生成'+kinds[kind]+'建议，可预览并编辑。'}])
      }
      write('');review(undefined)
    }catch(e){fail(errorText(e))}
    finally{unsubscribe?.();wait('');agree(false)}
  }
  async function apply(){
    if(!sent||busy||!checked)return
    const required={name:[name,'请输入名称'],description:[description,'请输入功能描述'],scenes:[scenes,'请至少填写一个使用场景'],...(step?{code:[code,'请填写完整的 Python 源码']}:{})}
    for(const [field,[value,message]] of Object.entries(required)){
      if(!value.trim()){
        mark(field);fail(message);dialog.current?.querySelector<HTMLElement>('[name="'+field+'"]')?.focus();return
      }
    }
    const additions=pending&&generatedSummary(pending)
    if(!await confirmAction('应用方案到本机草稿？','将替换当前草稿，包括未保存的编辑。不会自动运行或上传。'+(additions?'草稿将包含 '+additions+'，保存'+kinds[kind]+'时才会入库。':''),'校验并替换'))return
    fail('');wait('正在本机校验定义…');mark('')
    try{
      const scenarios=scenes.split('\n').map(v=>v.trim()).filter(Boolean)
      const options=parseObject(config)
      const fields={name:name.trim(),description:description.trim(),scenarios,category:options.category,tags:options.tags}
      const graph=step?undefined:compile(options.nodes,sent.catalog)
      const content=step?{...options,...fields,code}:{...fields,...graph}
      const generated=referencedGenerated(kind,graph?.nodes,sent)
      await call('llmValidate',{kind,turns,...revision,includeSource:sent.includeSource,progressive:!!sent.progressive,digest:sent.digest,value:content,...generated})
      const patch:Patch={name:fields.name,description:fields.description,scenes:scenarios.join('\n'),
        category:categoryName(options.category),tags:(options.tags??[]).join('，'),changelog:'AI 辅助生成，待本机测试'}
      if(step)Object.assign(patch,{
        code,input:pretty(options.input_schema),output:pretty(options.output_schema),timeout:options.timeout_seconds??60,
        abilities:options.capabilities??[],platforms:options.platforms??['windows','macos'],confirm:true,idempotent:false,retries:0,interval:3,
        deps:(options.dependencies??[]).map((d:{name:string;version:string})=>d.name+'=='+d.version).join('\n')
      })
      else{
        patch.graph=graph?.nodes as Card[]
        Object.assign(patch,generated)
        refreshCatalog()
      }
      onApply(patch);close()
    }catch(e){fail(e instanceof SyntaxError?'配置不是有效的 JSON，请检查括号和引号。':errorText(e));check(false)}
    finally{wait('')}
  }
  return <dialog className="composer-dialog" ref={dialog} aria-label={title}
    aria-busy={!!busy} onCancel={e=>{e.preventDefault();void once(discard)}}>
    <header><h2 className="grow"><Sparkles/>{title}</h2>
      <AiSettingsButton disabled={!!busy} onChanged={loadSettings} hasDraft={!!preview||!!history.length}/>
      <button disabled={!!busy} type="button" aria-label="关闭" onClick={()=>once(discard)}><X/></button></header>
    {settings&&<p className="composer-target">{settings.model} · {settings.endpoint}</p>}
    {base&&<div className="revision-base">
      <strong>{base.name}</strong>
      <p>根据已保存的内容修订。应用后只替换草稿，保存时才会更新本机资源。</p>
    </div>}
    <fieldset className="composer-fields" disabled={!!busy}>
      {settings&&<div className="composer-probe">
        <div className="grow">
          <p>测试只发送固定消息「{settings.testMessage}」，不发送需求与本机候选。</p>
          {testResult&&<p className={testResult.ok?'probe-success':'probe-failed'} role={testResult.ok?'status':'alert'}>{testResult.message}</p>}
        </div>
        <button type="button" onClick={()=>once(testConnection)}>{busy==='正在测试连接…'?'测试中…':'测试连接'}</button>
      </div>}
      {history.length>0&&<div className="composer-history">{history.map((t,i)=>
        <div key={i}><p>{t.request}</p><strong>{t.reply}</strong></div>)}</div>}
      {preview?<div className="composer-phase">
        <h3>确认发送范围</h3>
        {preview.progressive&&<div className="composer-stages">
          <strong>渐进式生成 · 本轮最多计费 {preview.progressive.maxCalls} 次</strong>
          <p>{step?'先规划步骤的输入输出，本机检查后再请求代码。':'先规划节点和连接，本机校验后复用已有资源，每个缺失步骤再请求一次。'}
            最后在本机组装并校验，不自动执行。可中途停止，不自动重试。</p>
        </div>}
        <p className="composer-target">每次请求最多等待 {duration(preview.timeoutSeconds)}{preview.body.max_tokens&&
          <> · 输出上限 {preview.body.max_tokens.toLocaleString('zh-CN')} tokens</>}</p>
        <p>{preview.progressive?'首次':'将'}发送历次需求、本轮补充、生成规则和管理员补充提示词。{base&&(step?'附带原版参数类型和必填信息。':'附带原版匿名节点、连接、循环设置和端口映射。')}{includeSource?'':'不附带脚本源码。'}不附带业务文件、运行记录或未保存的草稿。</p>
        {preview.progressive&&<p>后续请求按规划结果动态生成，只发送已核对的需求、当前步骤的匿名接口约定和固定实现规则。不会回传已生成的代码或本机校验错误。</p>}
        {includeSource&&<details open className="composer-warning"><summary>将发送原版 Python 源码，请检查敏感信息</summary><pre>{base?.code}</pre></details>}
        <p className="composer-current">{prompt.trim()}</p>
        {(!!preview.catalog.length||!!preview.stepCatalog?.length)&&<>
          <p>候选名称和版本仅在本机显示。模型只接收代号、匿名字段结构、类型、必填性和命中的需求关键词。嵌套字段代号由本机映射，原始字段名不随候选发送。</p>
          <Candidates catalog={preview.catalog} label={kind==='assistant'?'可复用流程':'可复用步骤'} prefix="r"/>
          <Candidates catalog={preview.stepCatalog??[]} label="可用于补齐流程的步骤" prefix="s"/>
        </>}
        {kind==='workflow'&&<p className="composer-warning">{preview.catalog.length?'缺少的步骤将由模型生成。':'未找到可用的本机步骤，模型将生成所需步骤。'}请在应用前核对新脚本和权限。</p>}
        {kind==='assistant'&&<p className="composer-warning">{preview.catalog.length?'模型优先复用本机流程。':'未找到可用的本机流程。'}模型会补齐缺少的流程和步骤。应用前请核对流程连接、脚本、权限与依赖。</p>}
        <details><summary>{preview.progressive?'查看首次规划请求正文与后续实现规则':'查看实际请求正文'}</summary><pre>{pretty(preview.body)}</pre>
          {preview.progressive?<><p>后续请求的固定实现规则</p><pre>{preview.progressive.implementationInstruction}</pre></>:
            allowRetry&&<><p>自动重试时只在系统消息末尾追加以下文字</p><pre>{preview.retryInstruction}</pre></>}
        </details>
        {busy!==generating&&<>
          {!preview.progressive&&<label className="composer-check"><input type="checkbox" checked={allowRetry} onChange={e=>{permitRetry(e.target.checked);agree(false)}}/>
            允许格式或校验失败时自动重新生成一次，最多产生两次调用费用。</label>}
          <label className="composer-check"><input type="checkbox" checked={consent} onChange={e=>agree(e.target.checked)}/>
            已检查发送内容，确认没有业务数据、密钥或敏感信息，同意{preview.progressive?'按本轮范围分次':''}发往上述服务。</label>
          <footer><button onClick={()=>{review(undefined);agree(false);fail('')}}>返回修改</button>
            <button className="primary" disabled={!consent} onClick={()=>once(generate)}><Send/>发送并生成</button></footer>
        </>}
      </div>:<>
        {sent&&<div className="composer-phase" onChange={()=>{check(false);mark('')}}>
          <h3><CheckCircle2/>{base?'修订预览':'方案预览'}</h3>
          {sent.stages&&<p className="composer-stages" role="status">渐进式生成完成 · 调用模型 {sent.stages.calls} 次
            {kind==='assistant'&&<> · 新增 {sent.stages.workflows} 个流程</>} · 新增 {sent.stages.steps} 个步骤</p>}
          {base&&<details><summary>对照原版 · 仅在本机查看</summary>
            <p>{base.description}</p>
            {step?<pre className="source-code">{base.code}</pre>:<ol className="composer-plan">{planLabels(pretty({nodes:base.nodes}),sent.catalog).map((label,i)=><li key={i}>{label}</li>)}</ol>}
            <pre>{pretty({input_schema:base.input_schema,output_schema:base.output_schema,...(step?{dependencies:base.dependencies,capabilities:base.capabilities}:{nodes:base.nodes})})}</pre>
          </details>}
          {base&&<p className="composer-warning">{step?'核对修改后的脚本、参数、权限与依赖。应用后开启执行确认并关闭自动重试。':'请核对节点、连接、循环设置和参数映射。改变编排后，入口参数和输出会重新计算。'}</p>}
          <label>名称<RequiredMark/><input name="name" required aria-invalid={invalid==='name'} value={name} onChange={e=>setName(e.target.value)}/></label>
          <label>功能描述<RequiredMark/><input name="description" required aria-invalid={invalid==='description'} value={description} onChange={e=>describe(e.target.value)}/></label>
          <label>使用场景<RequiredMark/><textarea name="scenes" required aria-invalid={invalid==='scenes'} value={scenes} rows={2} onChange={e=>setScenes(e.target.value)}/></label>
          {step?<label>Python 源码<RequiredMark/><textarea name="code" required aria-invalid={invalid==='code'} className="code source-code" rows={9} spellCheck={false} value={code} onChange={e=>setCode(e.target.value)}/></label>:
            <ol className="composer-plan">{planLabels(config,sent.catalog).map((label,i)=><li key={i}>{label}</li>)}</ol>}
          {pending&&<GeneratedResources target={kind} generated={pending} library={sent.stepCatalog??[]}/>}
          <details><summary>{step?'编辑参数、依赖与运行设置':'编辑节点和映射'} · JSON</summary>
            <textarea className="code" aria-label="编辑方案配置" rows={10} spellCheck={false} value={config} onChange={e=>setConfig(e.target.value)}/>
          </details>
          <p>{step?'应用后默认开启关键步骤确认，请审阅代码并在本机测试。':'未指定的输入会按同名兼容字段匹配，其余作为运行参数。应用后可继续调整画布。'}</p>
        </div>}
        {sent&&<><label className="composer-check"><input type="checkbox" checked={checked} onChange={e=>check(e.target.checked)}/>
          已审阅，允许替换当前编辑内容。只更新本机草稿，不运行、不发布。</label>
          <footer><button className="primary" disabled={!checked} onClick={()=>once(apply)}>校验并应用到草稿<ArrowRight/></button></footer></>}
        {settings&&<div className="composer-phase">
          {base&&step&&<label className="composer-check"><input type="checkbox" checked={includeSource} onChange={e=>{attach(e.target.checked);agree(false)}}/>
            附带原版 Python 源码供模型修改。请先确认代码可发送至上述服务。</label>}
          {!base&&<>
            <div className="composer-mode" role="radiogroup" aria-label="生成方式">
              <strong>生成方式</strong>
              {[true,false].map(mode=><label key={String(mode)}>
                <input type="radio" name="generation-mode" checked={progressive===mode}
                  onChange={()=>{setProgressive(mode);agree(false);fail('')}}/>
                {mode?'渐进式生成':'单次生成'}
              </label>)}
            </div>
            <p className="composer-target">{progressive?
              step?'先确定输入输出，再生成代码。本机逐阶段校验。':'先规划并校验连接，再逐个编写缺少的步骤，最后在本机组装。':
              '一次请求生成完整方案，可在发送前选择是否允许重试。'}</p>
          </>}
          <label>{history.length?'补充要求并重新生成':base?'希望如何修改原版？':'描述你希望完成的任务'}
            <textarea ref={requestField} rows={3} maxLength={4000} value={prompt} onChange={e=>write(e.target.value)}
              onKeyDown={e=>sendKey(e.nativeEvent,()=>void once(inspect))}
              placeholder={base?(step?'描述原有逻辑和要调整的部分，例如保留去空格逻辑，增加空值处理。':'说明要保留的节点以及要增加、删除或调整的操作。'):step?'例如，接收一段文本，去除首尾空格并返回结果。':kind==='assistant'?'例如，每隔 10 秒检查新邮件，分析本轮邮件后再等待下一轮。':'例如，先整理空格，再将英文转为大写。'}/>
          </label>
          <p>Enter 发送前核对，Shift+Enter 换行。请勿填写脚本、真实路径或业务数据。{base&&step&&!includeSource&&'当前只提供参数类型，请说明要保留的原有逻辑。'}{!step&&'优先复用本机'+(kind==='assistant'?'流程和步骤':'步骤')+'，缺失时自动补齐。'}</p>
          <footer>{!!history.length&&<button onClick={()=>once(async()=>{
            if(await confirmAction('重新开始？','当前对话和未应用的方案将被清除。','重新开始')){
              setHistory([]);write('');remember(undefined);attach(false);fail('')
            }
          })}>重新开始</button>}
            <button disabled={!prompt.trim()} className={sent?'':'primary'} onClick={()=>once(inspect)}>预览发送内容<ArrowRight/></button></footer>
        </div>}
      </>}
    </fieldset>
    {busy===generating?<GenerationProgress progress={progress} maxCalls={preview?.progressive?.maxCalls}/>:busy&&<p role="status" className={!settings?'skeleton':''}>{busy}</p>}
    {error&&<div ref={errorBox} className="error" role="alert">{settings?'AI_COMPOSE':'AI_CONFIG'} · {error}
      {!settings&&<button disabled={!!busy} onClick={()=>once(loadSettings)}>重新读取配置</button>}
    </div>}
  </dialog>
}
function Candidates({catalog,label,prefix}:{catalog:Spec[];label:string;prefix:'r'|'s'}){
  if(!catalog.length)return null
  return <div className="candidate-group">
    <strong>{label} · {catalog.length}</strong>
    <div className="composer-candidates">{catalog.map((p,i)=>
      <span key={key(p)}><code>{prefix}{i+1}</code>{p.name}</span>)}</div>
  </div>
}
function previewGenerated(kind:Kind,config:string,source:Generated){
  try{return referencedGenerated(kind,parseObject(config).nodes,source)}
  catch{return undefined} // Keep an invalid in-progress JSON edit local until validation.
}
export function GeneratedResources({target,generated,library}:{target:Kind;generated:Required<Generated>;library:Meta[]}){
  const summary=generatedSummary(generated)
  if(!summary)return null
  const {generatedWorkflows,generatedSteps}=generated
  const steps=[...generatedSteps,...library.filter(item=>item.kind==='step')]
  return <div className="generated-resources">
    <p className="composer-warning">保存{kinds[target]}时将一并保存 {summary}。仅保留仍被引用的新资源。{!!generatedSteps.length&&'新步骤执行前需确认。'}</p>
    {generatedWorkflows.map(flow=><details key={key(flow)}>
      <summary>新增流程 · {flow.name} · 查看步骤与映射</summary>
      <p>{flow.description}</p>
      <ol className="composer-plan">{planLabels(pretty({nodes:flow.nodes}),steps).map((label,i)=><li key={i}>{label}</li>)}</ol>
      <details><summary>查看流程定义</summary><pre>{pretty(flow)}</pre></details>
    </details>)}
    <GeneratedSteps steps={generatedSteps}/>
  </div>
}
function GeneratedSteps({steps}:{steps:Spec[]}){
  return <div className="generated-steps">{steps.map(step=>{
    const {uuid,version,code,...definition}=step
    return <details key={key(step)}>
      <summary>新增步骤 · {step.name} · 查看脚本与定义</summary>
      <p>{step.description}</p>
      <p>能力声明　{step.capabilities?.join('、')||'无'}　依赖　{step.dependencies?.map(d=>d.name+'=='+d.version).join('、')||'无'}</p>
      <pre className="source-code">{code}</pre><pre>{pretty(definition)}</pre>
    </details>
  })}</div>
}
function planLabels(config:string,catalog:Meta[]){
  try{
    const nodes=parseObject(config).nodes as Card[]
    const {followers}=loopScope(nodes)
    return nodes.map(c=>{
      const name=catalog.find(v=>key(v)===key(c))?.name??'未知节点'
      const loop=c.loop?' · '+(c.loop.count===0?'持续循环':'执行 '+c.loop.count+' 次')+'，间隔 '+c.loop.interval_seconds+' 秒':followers.has(c.id)?' · 每轮执行':''
      const group=c.loop?.group?' · '+loopGroupLabel(c.loop.group):''
      return c.id+' · '+name+group+loop+' · '+(c.depends_on.length?'等待 '+c.depends_on.join('、'):'从起点开始')
    })
  }catch{return ['请检查节点定义。']}
}
