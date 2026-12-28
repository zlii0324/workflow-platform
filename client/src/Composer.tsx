import {useEffect,useRef,useState} from 'react'
import {ArrowRight,CheckCircle2,Send,Sparkles,X} from 'lucide-react'
import {compileGraph,type Card} from './graph.ts'
import {key,kinds,parseObject,pretty,type Kind,type Spec} from './model.ts'
import {useSession} from './session.tsx'
import {AiSettingsButton} from './AiSettings.tsx'
import './composer.css'

type Settings={endpoint:string;model:string;testMessage:string}
type Preview={settings:Settings;digest:string;catalog:Spec[];body:{messages:{role:string;content:string}[]}}
type Patch={
  name:string;description:string;scenes:string;category:string;tags:string;changelog:string;graph?:Card[]
  input?:string;output?:string;code?:string;timeout?:number;confirm?:boolean;abilities?:string[];platforms?:string[]
  deps?:string;idempotent?:boolean;retries?:number;interval?:number
}
type Props={kind:Kind;onApply:(patch:Patch)=>void}
type Proposal={name:string;description:string;scenarios:string[];code?:string;nodes?:Card[]}
type Turn={request:string;reply:string}
const errorText=(e:unknown)=>e instanceof Error?e.message:'请求失败，请重试。'

export function Composer(props:Props){
  const [open,show]=useState(false)
  return <>
    <button type="button" className="composer-trigger" onClick={()=>show(true)}>
      <Sparkles/>{props.kind==='step'?'AI 生成步骤':'AI 编排'}
    </button>
    {open&&<ComposerDialog {...props} close={()=>show(false)}/>}
  </>
}

function ComposerDialog({kind,onApply,close}:Props & {close:()=>void}){
  const dialog=useRef<HTMLDialogElement>(null)
  const {call}=useSession()
  const step=kind==='step'
  const [settings,configure]=useState<Settings>()
  const [testResult,report]=useState<{ok:boolean;message:string}>()
  const [busy,wait]=useState('读取模型配置…'),[error,fail]=useState('')
  const [history,setHistory]=useState<Turn[]>([]),[prompt,write]=useState('')
  const [preview,review]=useState<Preview>(),[sent,remember]=useState<Preview>()
  const [consent,agree]=useState(false),[checked,check]=useState(false)
  const [name,setName]=useState(''),[description,describe]=useState(''),[scenes,setScenes]=useState('')
  const [code,setCode]=useState(''),[config,setConfig]=useState('')
  const turns=history.map(t=>t.request)
  const instructions=[...turns,prompt.trim()]
  useEffect(()=>{
    dialog.current?.showModal()
    void loadSettings()
  },[])
  async function loadSettings(){
    wait('读取模型配置…');fail('');configure(undefined);report(undefined)
    review(undefined);remember(undefined);agree(false);check(false);setHistory([])
    try{configure((await call<{settings:Settings}>('llmPreview',{kind,turns:[]})).settings)}
    catch(e){fail(errorText(e))}
    finally{wait('')}
  }
  async function testConnection(){
    if(busy||!settings)return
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
      const next=await call<Preview>('llmPreview',{kind,turns:instructions})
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
      if(!part)throw Error('只能使用本次检索到的本地版本。')
      return part
    })
    return compileGraph(kind==='assistant'?'assistant':'workflow',cards,parts)
  }
  async function generate(){
    if(!preview||!consent||busy)return
    fail('');wait('模型正在生成方案…')
    try{
      const result=await call<{value:Proposal}|{question:string}>('llmGenerate',
        {kind,turns:instructions,digest:preview.digest,consent:true})
      if('question' in result){
        setHistory([...history,{request:prompt.trim(),reply:result.question}]);remember(undefined)
      }else{
        const {name,description,scenarios,code,nodes,...options}=result.value
        if(!step)compile(nodes!,preview.catalog)
        setName(name);describe(description);setScenes(scenarios.join('\n'));setCode(code??'')
        setConfig(pretty(step?options:{...options,nodes}))
        remember(preview);check(false)
        setHistory([...history,{request:prompt.trim(),reply:'已生成'+kinds[kind]+'建议，可预览并编辑。'}])
      }
      write('');review(undefined)
    }catch(e){fail(errorText(e))}
    finally{wait('');agree(false)}
  }
  async function apply(){
    if(!sent||busy||!checked)return
    fail('');wait('正在本机校验定义…')
    try{
      const scenarios=scenes.split('\n').map(v=>v.trim()).filter(Boolean)
      const options=parseObject(config)
      const fields={name:name.trim(),description:description.trim(),scenarios,category:options.category,tags:options.tags}
      const content=step?{...options,...fields,code}:{...fields,...compile(options.nodes,sent.catalog)}
      await call('llmValidate',{kind,turns,digest:sent.digest,value:content})
      const patch:Patch={name:fields.name,description:fields.description,scenes:scenarios.join('\n'),
        category:options.category??'general',tags:(options.tags??[]).join('，'),changelog:'AI 辅助生成，待本机测试'}
      if(step)Object.assign(patch,{
        code,input:pretty(options.input_schema),output:pretty(options.output_schema),timeout:options.timeout_seconds??60,
        abilities:options.capabilities??[],platforms:options.platforms??['windows','macos'],confirm:true,idempotent:false,retries:0,interval:3,
        deps:(options.dependencies??[]).map((d:{name:string;version:string})=>d.name+'=='+d.version).join('\n')
      })
      else patch.graph=compile(options.nodes,sent.catalog).nodes as Card[]
      onApply(patch);close()
    }catch(e){fail(e instanceof SyntaxError?'配置不是有效的 JSON，请检查括号和引号。':errorText(e));check(false)}
    finally{wait('')}
  }
  return <dialog className="composer-dialog" ref={dialog} aria-label={'AI 辅助创建'+kinds[kind]}
    onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <header><h2 className="grow"><Sparkles/>AI 辅助创建{kinds[kind]}</h2>
      <AiSettingsButton disabled={!!busy} onChanged={loadSettings} hasDraft={!!preview||!!history.length}/>
      <button disabled={!!busy} type="button" aria-label="关闭" onClick={close}><X/></button></header>
    {settings&&<p className="composer-target">{settings.model} · {settings.endpoint}</p>}
    <fieldset className="composer-fields" disabled={!!busy}>
      {settings&&<div className="composer-probe">
        <div className="grow">
          <p>测试只发送固定消息「{settings.testMessage}」，不发送需求与本机候选。</p>
          {testResult&&<p className={testResult.ok?'probe-success':'probe-failed'} role={testResult.ok?'status':'alert'}>{testResult.message}</p>}
        </div>
        <button type="button" onClick={testConnection}>{busy==='正在测试连接…'?'测试中…':'测试连接'}</button>
      </div>}
      {history.length>0&&<div className="composer-history">{history.map((t,i)=>
        <div key={i}><p>{t.request}</p><strong>{t.reply}</strong></div>)}</div>}
      {preview?<div className="composer-phase">
        <h3>确认发送范围</h3>
        <p>将发送历次需求、本轮补充、生成规则和管理员补充提示词。本机脚本、业务文件、运行记录与旧方案不会附加。</p>
        <p className="composer-current">{prompt.trim()}</p>
        {!!preview.catalog.length&&<>
          <p>候选名称和版本仅在本机显示。模型只接收代号、接口类型、必填性和命中的需求关键词。</p>
          <div className="composer-candidates">{preview.catalog.map((p,i)=>
            <span key={key(p)}><code>r{i+1}</code>{p.name} · v{p.version}</span>)}</div>
        </>}
        <details><summary>查看实际请求正文</summary><pre>{pretty(preview.body)}</pre></details>
        <label className="composer-check"><input type="checkbox" checked={consent} onChange={e=>agree(e.target.checked)}/>
          已检查发送内容，确认没有业务数据、密钥或敏感信息，同意发往上述服务。</label>
        <footer><button onClick={()=>{review(undefined);fail('')}}>返回修改</button>
          <button className="primary" disabled={!consent} onClick={generate}><Send/>发送并生成</button></footer>
      </div>:<>
        {sent&&<div className="composer-phase" onChange={()=>check(false)}>
          <h3><CheckCircle2/>方案预览</h3>
          <label>名称<input value={name} onChange={e=>setName(e.target.value)}/></label>
          <label>功能描述<input value={description} onChange={e=>describe(e.target.value)}/></label>
          <label>使用场景<textarea value={scenes} rows={2} onChange={e=>setScenes(e.target.value)}/></label>
          {step?<label>Python 源码<textarea className="code dark" rows={9} spellCheck={false} value={code} onChange={e=>setCode(e.target.value)}/></label>:
            <ol className="composer-plan">{planLabels(config,sent.catalog).map((label,i)=><li key={i}>{label}</li>)}</ol>}
          <details><summary>{step?'编辑参数、依赖与运行设置':'编辑锁定版本和映射'} · JSON</summary>
            <textarea className="code" aria-label="编辑方案配置" rows={10} spellCheck={false} value={config} onChange={e=>setConfig(e.target.value)}/>
          </details>
          <p>{step?'应用后默认开启关键步骤确认，请审阅代码并在本机测试。':'未指定的输入会按同名兼容字段匹配，其余作为运行参数。应用后可继续调整画布。'}</p>
        </div>}
        {sent&&<><label className="composer-check"><input type="checkbox" checked={checked} onChange={e=>check(e.target.checked)}/>
          已审阅，允许替换当前编辑内容。只更新本机草稿，不运行、不发布。</label>
          <footer><button className="primary" disabled={!checked} onClick={apply}>校验并应用到草稿<ArrowRight/></button></footer></>}
        {settings&&<div className="composer-phase">
          <label>{history.length?'补充要求并重新生成':'描述你希望完成的任务'}
            <textarea rows={3} maxLength={4000} value={prompt} onChange={e=>write(e.target.value)}
              placeholder={step?'例如，接收一段文本，去除首尾空格并返回结果。':'例如，先整理空格，再将英文转为大写。'}/>
          </label>
          <p>仅填写抽象需求，请勿粘贴脚本、真实路径或业务数据。{!step&&'将从已保存、可用的本机资源中检索。'}</p>
          <footer>{!!history.length&&<button onClick={()=>{setHistory([]);write('');remember(undefined);fail('')}}>重新开始</button>}
            <button disabled={!prompt.trim()} className={sent?'':'primary'} onClick={inspect}>预览发送内容<ArrowRight/></button></footer>
        </div>}
      </>}
    </fieldset>
    {busy&&<p role="status">{busy}</p>}
    {error&&<div className="error" role="alert">{error}</div>}
  </dialog>
}
function planLabels(config:string,catalog:Spec[]){
  try{
    return (parseObject(config).nodes as Card[]).map(c=>{
      const name=catalog.find(v=>key(v)===key(c))?.name??'未知节点'
      return c.id+' · '+name+' v'+c.version+' · '+(c.depends_on.length?'等待 '+c.depends_on.join('、'):'从起点开始')
    })
  }catch{return ['请检查节点定义。']}
}
