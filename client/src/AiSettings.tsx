import {useEffect,useRef,useState} from 'react'
import {createPortal} from 'react-dom'
import {RequiredMark} from './RequiredMark.tsx'
import {confirmAction} from './confirm.ts'
import {FileInput,CheckCircle2,Plug,RotateCcw,SlidersHorizontal,X} from 'lucide-react'
import {useSession} from './session.tsx'
import './ai-settings.css'

type AiSettings={
  baseUrl:string;model:string;profile:'auto'|'deepseek'|'compatible'
  hasKey:boolean;custom:boolean;allowedHosts:string[];canStoreKey:boolean
}
type Props={disabled?:boolean;onChanged?:()=>void;hasDraft?:boolean}
type Operation='read'|'save'|'test'|'reset'|'import'
const localHosts=['localhost','127.0.0.1','[::1]']

function endpoint(address:string){
  try{
    const url=new URL(address)
    const path=url.pathname.replace(/\/+$/,'')
    url.pathname=path.endsWith('/chat/completions')?path:path+'/chat/completions'
    return url
  }catch{return null}
}

function checkAddress(address:string,allowed:string[]){
  const url=endpoint(address)
  if(!url||!/^https?:\/\//i.test(address)||/[\s\\]/.test(address))return '请填写完整的 HTTP 或 HTTPS 地址。'
  if(url.username||url.password||url.search||url.hash)return '地址中不能包含凭据、查询参数或片段。'
  if(!localHosts.includes(url.hostname)){
    if(url.protocol!=='https:')return '远程 API 必须使用 HTTPS。'
    if(allowed.length&&!allowed.includes(url.hostname))return '该主机不在允许名单中。'
  }
  return ''
}

export function AiSettingsButton({disabled,...props}:Props){
  const [open,show]=useState(false)
  return <>
    <button type="button" title="AI 访问凭证管理" disabled={disabled} onClick={()=>show(true)}><SlidersHorizontal/>AI 访问凭证管理</button>
    {open&&createPortal(<AiSettingsDialog {...props} close={()=>show(false)}/>,document.body)}
  </>
}

function AiSettingsDialog({onChanged,hasDraft,close}:Props & {close:()=>void}){
  const {call}=useSession()
  const dialog=useRef<HTMLDialogElement>(null),key=useRef<HTMLInputElement>(null)
  const [saved,setSaved]=useState<AiSettings>()
  const [address,setAddress]=useState(''),[model,setModel]=useState('')
  const [profile,setProfile]=useState<AiSettings['profile']>('auto')
  const [newKey,setNewKey]=useState(false),[clearKey,setClearKey]=useState(false)
  const [busy,setBusy]=useState<Operation|null>('read')
  const [importId,stage]=useState<string>()
  const [touched,touch]=useState({address:false,model:false})
  const [status,report]=useState(''),[error,fail]=useState('')
  const baseUrl=address.trim()
  const allowed=saved?.allowedHosts??[]
  const changedEndpoint=endpoint(saved?.baseUrl??'')?.href!==endpoint(baseUrl)?.href
  const addressError=baseUrl?checkAddress(baseUrl,allowed):touched.address?'请输入模型服务的 API 地址。':''
  const modelError=model.trim()?(!/^[a-zA-Z0-9._:/-]{1,160}$/.test(model.trim())?'请使用模型 ID，只能包含字母、数字、点、短横线、下划线、冒号和斜杠。':''):touched.model?'请输入模型 ID。':''
  const dirty=!!saved&&(!!importId||newKey||clearKey||address!==saved.baseUrl||model!==saved.model||profile!==saved.profile)
  const keepBlocked=!!saved?.hasKey&&changedEndpoint&&!clearKey&&!newKey&&!importId
  const keyHint=importId?'已读取 OpenCode 密钥，输入可替换':clearKey?'将使用免密连接':!saved?.hasKey?'免密服务可留空'
    :changedEndpoint?'填写新密钥，或勾选下方免密选项':'已配置，留空保留原密钥'
  const canSubmit=!!saved&&!busy&&!!baseUrl&&!addressError&&!!model.trim()&&!modelError&&!keepBlocked
  const canSave=canSubmit&&(!(newKey||importId)||saved?.canStoreKey)
  useEffect(()=>{
    dialog.current?.showModal()
    void perform('read')
  },[])
  function forgetKey(){
    if(key.current)key.current.value=''
    setNewKey(false);stage(undefined)
  }
  function updateAddress(next:string){
    if(endpoint(next.trim())?.href!==endpoint(baseUrl)?.href)forgetKey()
    setAddress(next)
  }
  async function leave(){
    if(!busy&&(!dirty||await confirmAction('放弃凭证修改？','未保存的地址、模型和密钥将丢失。','放弃修改')))close()
  }
  async function perform(action:Operation){
    if(action==='reset'&&!await confirmAction('恢复设备默认设置？','将移除本机当前账号的个人配置和密钥。','恢复默认'))return
    if(action==='test'&&!await confirmAction('测试模型连接？','向 '+baseUrl+' 发送固定测试消息和所选密钥，可能消耗模型额度。','发送测试'))return
    if(action==='save'&&!await confirmAction('保存访问凭证？','将更新本机当前账号的模型配置，后续请求会发往 '+baseUrl+'。'+(hasDraft?'当前 AI 对话和方案预览将被清空。':''),'确认保存'))return
    if(action==='import'&&dirty&&!await confirmAction('覆盖当前输入？','用 OpenCode 首个服务的地址和密钥替换未保存的输入。','读取并替换'))return
    setBusy(action);fail('');report('')
    const apiKey=key.current?.value.trim()
    try{
      if(action==='import'){
        const next=await call<Pick<AiSettings,'baseUrl'|'model'|'profile'>&{importId:string}>('llmSettingsOpenCode')
        forgetKey();setClearKey(false);stage(next.importId)
        setAddress(next.baseUrl);setModel(next.model);setProfile(next.profile)
        report('已读取首个 provider 的地址与密钥。请核对地址，10 分钟内保存生效。')
        return
      }
      const fields={baseUrl,model:model.trim(),profile,...(clearKey?{clearKey:true}:apiKey?{apiKey}:importId?{importId}:{})}
      if(action==='test'){
        await call('llmSettingsTest',fields)
        report('连接成功，模型已回复 OK。测试不会保存修改。')
        return
      }
      const next=action==='save'?await call<AiSettings>('llmSettingsSave',fields)
        :await call<AiSettings>(action==='reset'?'llmSettingsReset':'llmSettings')
      setSaved(next);setAddress(next.baseUrl);setModel(next.model);setProfile(next.profile)
      forgetKey();setClearKey(false)
      if(action!=='read'){
        report(action==='save'?'个人设置已保存，立即生效。':'已恢复设备默认设置。')
        onChanged?.()
        if(action==='save')close()
      }
    }catch(e){
      const message=e instanceof Error?e.message:'操作失败，请重试。'
      fail(apiKey?message.replaceAll(apiKey,'••••'):message)
    }finally{setBusy(null)}
  }
  return <dialog className="ai-settings" aria-busy={!!busy} aria-label="AI 访问凭证管理" ref={dialog}
    onCancel={e=>{e.preventDefault();void leave()}}>
    <header><h2>AI 访问凭证管理</h2><div className="grow"/>
      {saved&&<span>{saved.custom?'个人设置':'设备默认'}</span>}
      <button type="button" aria-label="关闭 AI 访问凭证管理" disabled={!!busy} onClick={leave}><X/></button>
    </header>
    {busy==='read'&&<div className="skeleton" role="status">正在读取设置…</div>}
    {saved&&<>
      <p>个人设置仅用于本机当前服务器下的登录账号。{hasDraft&&'保存或恢复默认会清空当前 AI 对话和方案预览。'}</p>
      <button type="button" className="import-settings" disabled={!!busy} onClick={()=>perform('import')}><FileInput/>{busy==='import'?'正在读取…':'读取本机 OpenCode 配置'}</button>
      <fieldset disabled={!!busy} onChange={()=>{report('');fail('')}}>
        <label>API 地址<RequiredMark/><input type="url" required aria-invalid={!!addressError} aria-describedby={addressError?'ai-address-error':undefined}
            onBlur={()=>touch(old=>({...old,address:true}))} value={address} maxLength={2048} autoComplete="off" spellCheck={false}
          placeholder="https://api.example.com/v1" onChange={e=>updateAddress(e.target.value)}/></label>
        <p>支持服务根地址或完整的 /chat/completions 地址。本机可用 HTTP，远程需用 HTTPS。
          {allowed.length?'允许的远程主机为 '+allowed.join('、')+'。':'使用新远程主机前需确认。'}</p>
        {addressError&&<p id="ai-address-error" className="ai-warning" role="alert">{addressError}</p>}
        <div className="ai-model">
          <label>模型<RequiredMark/><input required value={model} aria-invalid={!!modelError} aria-describedby={modelError?'ai-model-error':undefined}
            onBlur={()=>touch(old=>({...old,model:true}))} maxLength={160} placeholder="填写服务提供的模型 ID" autoComplete="off"
            spellCheck={false} onChange={e=>setModel(e.target.value)}/></label>
          <label>协议<select value={profile} onChange={e=>setProfile(e.target.value as AiSettings['profile'])}>
            <option value="auto">自动识别</option><option value="deepseek">DeepSeek</option>
            <option value="compatible">OpenAI 兼容</option>
          </select></label>
        </div>
        {modelError&&<p role="alert" id="ai-model-error" className="ai-warning">{modelError}</p>}
        <label>API Key<input ref={key} type="password" autoComplete="new-password" disabled={clearKey} spellCheck={false}
          placeholder={keyHint}
          onChange={e=>{stage(undefined);setNewKey(!!e.target.value.trim())}}/></label>
        {saved.hasKey&&<label className="ai-clear">
          <input type="checkbox" checked={clearKey} onChange={e=>{forgetKey();setClearKey(e.target.checked)}}/>
          清除密钥，使用免密连接
        </label>}
        {keepBlocked&&!addressError&&baseUrl&&<p className="ai-warning" role="alert">接口地址已变更，请填写新密钥或勾选「清除密钥」。</p>}
        {!saved.canStoreKey&&<p className="ai-warning">系统安全存储不可用。可以测试新密钥，暂时无法保存新密钥。</p>}
      </fieldset>
      <p className="ai-probe">测试仅发送固定消息「请只回复 OK。」，不会发送需求或本机资源。</p>
    </>}
    {error&&<div className="error" role="alert">{error}</div>}
    {status&&<div className="ai-success" role="status"><CheckCircle2/>{status}</div>}
    <footer>
      <button type="button" disabled={!!busy} onClick={()=>perform('reset')}><RotateCcw/>{busy==='reset'?'恢复中…':'恢复默认'}</button>
      <div className="grow"/>
      {saved?<><button type="button" disabled={!canSubmit} onClick={()=>perform('test')}><Plug/>{busy==='test'?'测试中…':'测试连接'}</button>
        <button type="button" className="primary" disabled={!canSave} onClick={()=>perform('save')}>{busy==='save'?'保存中…':'保存'}</button></>:
        <button type="button" disabled={!!busy} onClick={()=>perform('read')}>重试</button>}
    </footer>
  </dialog>
}
